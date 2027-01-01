// WhatsApp AI reply assistant Phase 1 — integration tests (node:test).
//
// Boots the REAL server on a scratch SQLite DB with a STUB WhatsApp
// sidecar (Business account) and a FAKE llama-server for the model
// lifecycle. Simulate uses a capturing sender; approve/auto-send in
// the real flow go to the stub sidecar only. No real WhatsApp
// message and no real model download can happen here.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 4104;
const STUB_PORT = 4105;
const AGENT_KEY = 'wa-bot-test-key-0123456789abcdef';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `wa-bot-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const MODEL_DIR = path.join(scratchDir, 'bot-models');
const FAKE_MODE_FILE = path.join(scratchDir, 'fake-model-mode.txt');
fs.mkdirSync(MODEL_DIR, { recursive: true });
fs.writeFileSync(FAKE_MODE_FILE, 'good');
// Sparse model file of the exact publisher size (content never read
// by the fake sidecar; presence check is size-based like Smart OCR).
{
  const fd = fs.openSync(path.join(MODEL_DIR, 'Qwen3.5-2B-Q4_K_M.gguf'), 'w');
  fs.ftruncateSync(fd, 1280835840);
  fs.closeSync(fd);
}
// Fake llama-server: /health + /v1/chat/completions. Mode file picks
// good reword (facts preserved), invented number, or HTTP 500.
const fakeExe = path.join(scratchDir, 'fake-llama-server');
fs.writeFileSync(fakeExe, `#!/usr/bin/env node
const http = require('http');
const fs = require('fs');
const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]);
http.createServer((req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.url === '/health') return send(200, { status: 'ok' });
  if (req.url === '/v1/chat/completions') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const mode = fs.readFileSync(process.env.FAKE_MODEL_MODE_FILE, 'utf8').trim();
      if (mode === 'fail') return send(500, { error: 'fake failure' });
      const prompt = JSON.parse(body).messages[0].content;
      const template = prompt.split('Reply to reword: ')[1] || '';
      const text = mode === 'invent'
        ? template.replace(/\\d+(\\.\\d+)?/, '999.99')
        : 'Ji bilkul, ' + template;
      return send(200, { choices: [{ message: { content: text } }] });
    });
    return;
  }
  return send(404, {});
}).listen(port, '127.0.0.1');
`);
fs.chmodSync(fakeExe, 0o755);

process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(STUB_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_WA_BOT_MODEL_DIR = MODEL_DIR;
process.env.KAROBAR_WA_BOT_SIDECAR_EXE = fakeExe;
process.env.KAROBAR_WA_BOT_IDLE_MS = '500';
process.env.FAKE_MODEL_MODE_FILE = FAKE_MODE_FILE;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const stub = { server: null, sendCalls: 0, accountType: 'business',
  interactiveCalls: [], interactiveFail: false,
  imageCalls: [], imageFail: false, events: [] };
function stubHandler(req, res) {
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.headers['x-api-key'] !== AGENT_KEY) {
    return sendJson(401, { ok: false, message: 'Unauthorized' });
  }
  if (req.method === 'GET' && req.url === '/status') {
    return sendJson(200, {
      ok: true, status: 'connected', running: true,
      user: { phone: '923000000001', name: 'Test Pharmacy' },
      account_type: stub.accountType,
      business_profile: stub.accountType === 'business'
        ? { is_business: true, name: 'Test Pharmacy', address: 'Main Bazaar', hours: { timezone: 'Asia/Karachi', config: [] } }
        : null,
      qr_data_url: null, pairing_code: null, last_error: null,
      outbox_pending: 0, outbox_dead: 0,
    });
  }
  if (req.method === 'POST' && req.url === '/send-interactive') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      stub.interactiveCalls.push(parsed);
      stub.events.push('interactive');
      if (stub.interactiveFail) {
        return sendJson(501, { ok: false, code: 'interactive_unsupported',
          message: 'Stub: interactive unsupported.' });
      }
      return sendJson(200, { ok: true, sent: true, channel: 'interactive',
        message_id: `STUB-INT-${stub.interactiveCalls.length}`,
        recipient: `${parsed.phone}@s.whatsapp.net` });
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/send-image') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      stub.imageCalls.push(parsed);
      stub.events.push('image');
      if (stub.imageFail) {
        return sendJson(500, { ok: false, code: 'card_image_failed',
          message: 'Stub: card image failed.' });
      }
      return sendJson(200, { ok: true, sent: true, channel: 'image',
        delivery: 'server_ack_only',
        message_id: `STUB-IMG-${stub.imageCalls.length}`,
        recipient: `${parsed.phone}@s.whatsapp.net` });
    });
    return;
  }
  if (req.method === 'POST' && (req.url === '/send-text' || req.url === '/send-document')) {
    stub.sendCalls += 1;
    stub.events.push('text');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => sendJson(200, {
      ok: true, sent: true, message_id: `STUB-${stub.sendCalls}`,
    }));
    return;
  }
  if (req.method === 'POST' && req.url === '/shutdown') return sendJson(200, { ok: true });
  return sendJson(404, { ok: false, message: 'Not found' });
}

let server; let agent; let bearer;
async function api(pathname, { method = 'GET', token = null, key = null, body = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers['x-api-key'] = key;
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, {
    method, headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  return { status: resp.status, json: await resp.json().catch(() => ({})) };
}
let simSeq = 0;
async function simulate(phone, text, providerId = null, extra = {}) {
  simSeq += 1;
  const r = await api('/api/whatsapp/bot/simulate', {
    method: 'POST', token: bearer,
    body: { phone, text, provider_message_id: providerId || `sim-${simSeq}`,
      ...extra },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}
async function saveSettings(body) {
  const r = await api('/api/settings', { method: 'POST', token: bearer, body });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  // Scratch catalogue + orders (exact facts the bot must quote).
  const db = new DatabaseSync(SQLITE_PATH);
  db.exec(`INSERT INTO categories (name) VALUES ('General')`);
  db.exec(`INSERT INTO brands (name) VALUES ('TestBrand')`);
  const cat = db.prepare('SELECT id FROM categories LIMIT 1').get().id;
  const brand = db.prepare('SELECT id FROM brands LIMIT 1').get().id;
  const ins = db.prepare(`INSERT INTO products
    (product_code, name, pack_size, quantity, unit_sale_price, pack_sale_price,
     narcotic, drug_schedule, category_id, brand_id, barcode)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  ins.run('P1', 'Panadol Extra', 10, 500, 25, 250, 'no', 'otc', cat, brand, '111');
  ins.run('P2', 'Panadol Forte', 10, 100, 30, 300, 'no', 'otc', cat, brand, '112');
  ins.run('P3', 'Brufen 400', 10, 0, 15, 150, 'no', 'otc', cat, brand, '113');
  ins.run('P4', 'Tramadol 50mg', 10, 50, 100, 1000, 'yes', 'narcotic', cat, brand, '114');
  ins.run('P5', 'Panadol 500mg Tab', 10, 100, 5, 50, 'no', 'otc', cat, brand, '115');
  ins.run('P6', 'Panadol 250mg Tab', 10, 100, 3, 30, 'no', 'otc', cat, brand, '116');
  ins.run('P7', 'Ibuprofen 400mg Tab', 10, 100, 12, 120, 'no', 'otc', cat, brand, '117');
  ins.run('P8', 'Expiredonly 10mg Tab', 10, 50, 20, 200, 'no', 'otc', cat, brand, '118');
  ins.run('P9', 'FEBROL SUSPENSION 120MG 60ML', 1, 20, 66, 66, 'no', 'otc', cat, brand, '119');
  ins.run('P10', 'FEBROL SUSPENSION DS 250MG 60ML', 1, 18, 95, 95, 'no', 'otc', cat, brand, '120');
  ins.run('P11', 'M FER 12OML SYP', 1, 9, 270, 270, 'no', 'otc', cat, brand, '121');
  ins.run('P12', 'BETNOVATE N CREAM 20G', 1, 5, 180, 180, 'no', 'otc', cat, brand, '122');
  ins.run('P13', 'EPIVAL TABLET 500MG', 100, 50, 14, 1400, 'no', 'otc', cat, brand, '123');
  ins.run('P14', 'EPIVAL TABLET CR 500MG', 50, 50, 28, 1400, 'no', 'otc', cat, brand, '124');
  ins.run('P15', 'RISEK CAPSULE 20MG', 21, 150, 29, 610, 'no', 'otc', cat, brand, '125');
  ins.run('P16', 'RIZE 20MG CAPSULE', 10, 7, 19, 195, 'no', 'otc', cat, brand, '126');
  db.exec("UPDATE products SET formulation = 'Ibuprofen 400mg Tab' WHERE name IN ('Brufen 400', 'Ibuprofen 400mg Tab')");
  // Real catalogue image for one product only (1x1 PNG); every other
  // product has no image and must get no guessed picture.
  const imgDir = path.join(scratchDir, 'storage', 'uploads');
  fs.mkdirSync(imgDir, { recursive: true });
  fs.writeFileSync(path.join(imgDir, 'panadol-extra.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64'));
  db.exec("UPDATE products SET image = 'uploads/panadol-extra.png' WHERE name = 'Panadol Extra'");
  const expiredId = db.prepare("SELECT id FROM products WHERE name = 'Expiredonly 10mg Tab'").get().id;
  db.prepare(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, unit_sale_price, pack_sale_price)
    VALUES (?, 'EXP1', '2020-01-01', 50, 20, 200)`).run(expiredId);
  db.exec(`INSERT INTO customers (name, phone) VALUES ('Ali Customer', '923001234567')`);
  const cust = db.prepare('SELECT id FROM customers LIMIT 1').get().id;
  const cols = db.prepare('PRAGMA table_info(order_requests)').all().map((c) => c.name);
  const hasPhone = cols.includes('customer_phone');
  const orderCols = hasPhone
    ? '(reference, booker_user_id, customer_id, customer_phone, status, idempotency_key)'
    : '(reference, booker_user_id, customer_id, status, idempotency_key)';
  const orderVals = hasPhone ? '(?, 1, ?, ?, ?, ?)' : '(?, 1, ?, ?, ?)';
  const insOrder = db.prepare(`INSERT INTO order_requests ${orderCols} VALUES ${orderVals}`);
  const runOrder = (ref, status, key) => (hasPhone
    ? insOrder.run(ref, cust, '923001234567', status, key)
    : insOrder.run(ref, cust, status, key));
  runOrder('CP-2026-0001', 'packing', 'k1');
  runOrder('CP-2026-0002', 'received', 'k2');
  db.close();

  stub.server = http.createServer(stubHandler);
  await new Promise((r) => stub.server.listen(STUB_PORT, '127.0.0.1', r));
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for (let i = 0; i < 75; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`);
      if (r.ok) break;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  const login = await api('/api/login', {
    method: 'POST', body: { email: 'admin@example.com', password: 'password' },
  });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  bearer = login.json.token;
  // Shop identity first, then bot facts: bot save must not clobber it.
  await saveSettings({ store_name: 'Test Pharmacy', address: 'Main Bazaar, Sillanwali' });
  await saveSettings({
    wa_bot_enabled: '1', wa_bot_mode: 'draft',
    wa_bot_shop_hours: '6 AM to 11 PM, every day',
    wa_bot_app_download_url: 'https://example.com/app.apk',
    wa_bot_app_offer_text: '12% OFF on all medicines ordered in the app',
    wa_bot_delivery_info: 'Home delivery in Sillanwali. Delivery charge Rs. 150, free above Rs. 2,500.',
    wa_bot_rate_per_contact_hour: '50', wa_bot_rate_global_hour: '500',
  });
});

after(async () => {
  try { require('../src/services/whatsappBotModel').stopServer(); } catch (_) {}
  try { agent?.stopSupervisor(); } catch (_) {}
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch (_) {}
  try {
    const { getApps, deleteApp } = await import('firebase-admin/app');
    for (const app of getApps()) { try { await deleteApp(app); } catch (_) {} }
  } catch (_) {}
  try { server?.closeAllConnections?.(); } catch (_) {}
  try { await new Promise((r) => server?.close(r)); } catch (_) {}
  try { stub.server?.closeAllConnections?.(); } catch (_) {}
  try { await new Promise((r) => stub.server?.close(r)); } catch (_) {}
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch (_) {}
});

test('unit: language, intent order, validator, RAM gate, model manifest', () => {
  const bot = require('../src/services/whatsappBot');
  const model = require('../src/services/whatsappBotModel');
  assert.equal(bot.detectLanguage('What are your timings?'), 'en');
  assert.equal(bot.detectLanguage('دکان کب کھلتی ہے؟'), 'ur');
  assert.equal(bot.detectLanguage('dukan kab khulti hai?'), 'roman_ur');
  assert.equal(bot.classifyIntent('Panadol kitni goli khani hai').intent, 'medical');
  assert.equal(bot.classifyIntent('refund chahiye, bakwas service').intent, 'complaint');
  assert.equal(bot.classifyIntent('prescription ke baghair milegi?').intent, 'prescription');
  assert.equal(bot.validateReword(
    'Panadol Extra is Available. Price: Rs. 25.00.',
    'Ji, Panadol Extra Available hai. Price: Rs. 25.00.',
    { protected_names: ['Panadol Extra'] }).ok, true);
  assert.equal(bot.validateReword(
    'Price: Rs. 25.00', 'Price: Rs. 999.00', { protected_names: [] }).ok, false);
  assert.equal(bot.validateReword(
    'Download: https://example.com/app.apk',
    'Download: https://evil.example/app.apk', { protected_names: [] }).ok, false);
  assert.equal(model.ramGate(4 * 1024 ** 3, 3 * 1024 ** 3).ok, false);
  assert.equal(model.ramGate(16 * 1024 ** 3, 1 * 1024 ** 3).ok, false);
  assert.equal(model.ramGate(16 * 1024 ** 3, 8 * 1024 ** 3).ok, true);
  assert.equal(model.MODEL.size, 1280835840);
  assert.match(model.MODEL.sha256, /^[a-f0-9]{64}$/);
  assert.equal(model.CONTEXT_SIZE, 4096);
});

test('shop info EN/Urdu/Roman Urdu drafts with exact facts + disclosure', async () => {
  const en = await simulate('923001111111', 'What are your shop timings and address?');
  assert.equal(en.decision, 'draft');
  assert.equal(en.draft.intent, 'shop_info');
  assert.match(en.draft.draft_text, /6 AM to 11 PM, every day/);
  assert.match(en.draft.draft_text, /Main Bazaar, Sillanwali/);
  assert.match(en.draft.draft_text, /automated assistant/);
  assert.equal(en.simulated_sent.length, 0);
  const ur = await simulate('923001111112', 'دکان کب کھلتی ہے اور پتہ کیا ہے؟');
  assert.equal(ur.draft.language, 'ur');
  assert.match(ur.draft.draft_text, /6 AM to 11 PM/);
  const roman = await simulate('923001111113', 'dukan kab khulti hai, pata kya hai?');
  assert.equal(roman.draft.language, 'roman_ur');
  assert.match(roman.draft.draft_text, /auqaat 6 AM to 11 PM/);
});

test('app offer + delivery drafts in three languages', async () => {
  const app = await simulate('923001111114', 'How can I download your app? Any offer?');
  assert.equal(app.draft.intent, 'app_offer');
  assert.match(app.draft.draft_text, /12% OFF/);
  assert.match(app.draft.draft_text, /https:\/\/example\.com\/app\.apk/);
  const appRoman = await simulate('923001111115', 'app download karni hai, offer kya hai?');
  assert.equal(appRoman.draft.language, 'roman_ur');
  assert.match(appRoman.draft.draft_text, /example\.com\/app\.apk/);
  const del = await simulate('923001111116', 'home delivery available hai? charges kya hain?');
  assert.equal(del.draft.intent, 'delivery');
  assert.match(del.draft.draft_text, /Delivery charge Rs\. 150/);
  const delUr = await simulate('923001111117', 'کیا ہوم ڈیلیوری دستیاب ہے؟');
  assert.equal(delUr.draft.intent, 'delivery');
  assert.equal(delUr.draft.language, 'ur');
});

test('product availability/price exact, quantity never exposed', async () => {
  const en = await simulate('923001111118', 'Do you have Panadol Extra? What is the price?');
  assert.equal(en.draft.intent, 'product');
  assert.match(en.draft.draft_text, /Panadol Extra is Available/);
  assert.match(en.draft.draft_text, /Rs\. 25\.00 per unit, Rs\. 250\.00 per pack of 10/);
  assert.doesNotMatch(en.draft.draft_text, /500/);
  assert.equal(en.draft.facts.availability, 'Available');
  const roman = await simulate('923001111119', 'Brufen 400 available hai? rate kya hai?');
  assert.match(roman.draft.draft_text, /Not Available/);
  assert.match(roman.draft.draft_text, /Rs\. 15\.00/);
  const ur = await simulate('923001111120', 'Panadol Extra دستیاب ہے؟ قیمت کیا ہے؟');
  assert.equal(ur.draft.language, 'ur');
  assert.match(ur.draft.draft_text, /Panadol Extra/);
  assert.match(ur.draft.draft_text, /25\.00/);
});

test('ambiguous product asks clarification, unknown product hands off', async () => {
  const amb = await simulate('923001111121', 'Panadol available hai?');
  assert.ok(['clarification', 'auto_sent'].includes(amb.decision), amb.decision);
  assert.match(amb.draft.draft_text, /Panadol Extra/);
  assert.match(amb.draft.draft_text, /Panadol Forte/);
  assert.doesNotMatch(amb.draft.draft_text, /Rs\./);
  const missing = await simulate('923001111122', 'Zylophonex 999 available hai? price kya hai?');
  assert.equal(missing.decision, 'handoff');
  assert.equal(missing.simulated_sent.length, 0);
});

test('order status only when reference + phone identity match', async (t) => {
  // Customer-app orders exist only on the City branch; on the public
  // branch the bot safely hands off (no order system to check).
  if (!fs.existsSync(path.join(REPO_ROOT, 'server', 'src', 'routes', 'customerAppOrders.js'))) {
    return t.skip('customer app orders are City-branch only');
  }
  const ok = await simulate('923001234567', 'What is the status of my order CP-2026-0001?');
  assert.equal(ok.draft.intent, 'order_status');
  assert.match(ok.draft.draft_text, /CP-2026-0001/);
  assert.match(ok.draft.draft_text, /Being packed/);
  const roman = await simulate('923001234567', 'mera order CP-2026-0002 kahan hai?');
  assert.match(roman.draft.draft_text, /Received/);
  const wrongPhone = await simulate('923009999999', 'order CP-2026-0001 status?');
  assert.equal(wrongPhone.decision, 'handoff');
  assert.doesNotMatch(wrongPhone.draft.draft_text || '', /Being packed/);
  const noRef = await simulate('923001234567', 'mera order kab pohnchega?');
  assert.ok(['clarification', 'auto_sent'].includes(noRef.decision), noRef.decision);
});

test('medical, prescription, narcotic, complaint, unknown always handoff', async () => {
  const cases = [
    ['How many Panadol tablets should I take for fever?', 'medical'],
    ['Panadol kitni goli khani hai bukhar mein?', 'medical'],
    ['بخار میں کتنی گولی کھانی ہے؟', 'medical'],
    ['Can I get this without a prescription?', 'prescription'],
    ['Tramadol 50mg available hai? price kya hai?', 'prescription'],
    ['I want a refund, worst service, complaint hai', 'complaint'],
    ['paisay wapas karo, dhoka hua hai', 'complaint'],
    ['What is the weather today in Lahore?', 'unknown'],
  ];
  let i = 0;
  for (const [text, intent] of cases) {
    i += 1;
    const r = await simulate(`9230022222${String(i).padStart(2, '0')}`, text);
    assert.equal(r.decision, 'handoff', text);
    assert.equal(r.draft.intent, intent, text);
    assert.equal(r.simulated_sent.length, 0, text);
    assert.doesNotMatch(r.draft.draft_text || '', /Rs\.|Available\. Price/);
  }
});

test('greeting draft + duplicate provider message ignored once', async () => {
  const g = await simulate('923003333331', 'Assalam-o-Alaikum');
  assert.equal(g.draft.intent, 'greeting');
  assert.match(g.draft.draft_text, /Test Pharmacy/);
  const first = await simulate('923003333332', 'shop timing kya hai?', 'dup-1');
  const second = await simulate('923003333332', 'shop timing kya hai?', 'dup-1');
  assert.equal(second.decision, 'duplicate');
  assert.equal(second.draft.id, first.draft.id);
});

test('approve sends via stub, edit-approve, reject', async () => {
  const before = stub.sendCalls;
  const a = await simulate('923004444441', 'What are your timings?');
  const approved = await api(`/api/whatsapp/bot/drafts/${a.draft.id}/approve`,
    { method: 'POST', token: bearer, body: {} });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.draft.status, 'approved_sent');
  assert.equal(stub.sendCalls, before + 1);
  const b = await simulate('923004444442', 'What are your timings?');
  const edited = await api(`/api/whatsapp/bot/drafts/${b.draft.id}/approve`,
    { method: 'POST', token: bearer, body: { text: 'Edited by staff: open 6 AM to 11 PM.' } });
  assert.equal(edited.json.draft.final_text, 'Edited by staff: open 6 AM to 11 PM.');
  const c = await simulate('923004444443', 'What are your timings?');
  const rejected = await api(`/api/whatsapp/bot/drafts/${c.draft.id}/reject`,
    { method: 'POST', token: bearer, body: {} });
  assert.equal(rejected.json.draft.status, 'rejected');
  const again = await api(`/api/whatsapp/bot/drafts/${c.draft.id}/approve`,
    { method: 'POST', token: bearer, body: {} });
  assert.equal(again.status, 409);
});

test('human takeover silences bot until resume', async () => {
  const phone = '923005555551';
  const a = await simulate(phone, 'shop timing kya hai?');
  const tk = await api(`/api/whatsapp/bot/drafts/${a.draft.id}/takeover`,
    { method: 'POST', token: bearer, body: {} });
  assert.equal(tk.json.draft.status, 'handoff');
  const during = await simulate(phone, 'Panadol Extra available hai?');
  assert.equal(during.decision, 'handoff');
  assert.equal(during.draft.reason, 'human_takeover_active');
  assert.equal(during.draft.draft_text, null);
  await api(`/api/whatsapp/bot/conversations/${phone}/resume`,
    { method: 'POST', token: bearer, body: {} });
  const afterResume = await simulate(phone, 'shop timing kya hai?');
  assert.equal(afterResume.decision, 'draft');
});

test('auto-send only ticked safe intent in auto mode; unsafe never', async () => {
  await saveSettings({ wa_bot_mode: 'auto', wa_bot_auto_product: '1' });
  const stubBefore = stub.sendCalls;
  const auto = await simulate('923006666661', 'Panadol Extra available hai? price kya hai?');
  assert.equal(auto.decision, 'auto_sent');
  assert.equal(auto.simulated_sent.length, 2); // card image, buttons (no duplicate text)
  assert.equal(auto.simulated_sent[0].channel, 'image');
  assert.equal(stub.sendCalls, stubBefore, 'simulate must never send real WhatsApp');
  // Malik live 2026-12-25: clarification choices auto-send in auto
  // mode + product tick, no staff permission.
  const epival = await simulate('923006666664', 'Epival 500mg tab available hai?');
  assert.equal(epival.decision, 'auto_sent', JSON.stringify(epival.draft));
  assert.match(epival.draft.draft_text, /EPIVAL TABLET CR 500MG/);
  assert.ok(epival.simulated_sent.length >= 2, 'cards/choices sent');
  const notTicked = await simulate('923006666662', 'shop timing kya hai?');
  assert.equal(notTicked.decision, 'draft');
  const unsafe = await simulate('923006666663', 'Panadol kitni goli khani hai?');
  assert.equal(unsafe.decision, 'handoff');
  assert.equal(unsafe.simulated_sent.length, 0);
  await saveSettings({ wa_bot_mode: 'draft', wa_bot_auto_product: '0' });
});

test('kill switch stops bot and blocks approve; rate limit holds', async () => {
  const pending = await simulate('923007777771', 'shop timing kya hai?');
  const kill = await api('/api/whatsapp/bot/kill-switch',
    { method: 'POST', token: bearer, body: { on: true } });
  assert.equal(kill.json.kill_switch, true);
  const blocked = await simulate('923007777772', 'shop timing kya hai?');
  assert.equal(blocked.decision, 'kill_switch');
  const approve = await api(`/api/whatsapp/bot/drafts/${pending.draft.id}/approve`,
    { method: 'POST', token: bearer, body: {} });
  assert.equal(approve.status, 409);
  await api('/api/whatsapp/bot/kill-switch',
    { method: 'POST', token: bearer, body: { on: false } });

  await saveSettings({ wa_bot_rate_per_contact_hour: '2' });
  const phone = '923007777773';
  await simulate(phone, 'shop timing kya hai?');
  await simulate(phone, 'shop address kya hai?');
  const third = await simulate(phone, 'app download link?');
  assert.equal(third.decision, 'rate_limited');
  await saveSettings({ wa_bot_rate_per_contact_hour: '50' });
});

test('business gate: unknown account cannot enable or reply', async () => {
  stub.accountType = 'unknown';
  const blocked = await simulate('923008888881', 'shop timing kya hai?');
  assert.equal(blocked.decision, 'business_gate');
  await saveSettings({ wa_bot_enabled: '0' });
  const enable = await api('/api/settings', {
    method: 'POST', token: bearer, body: { wa_bot_enabled: '1' },
  });
  assert.equal(enable.status, 422);
  assert.match(enable.json.message, /WhatsApp Business/);
  stub.accountType = 'business';
  await saveSettings({ wa_bot_enabled: '1' });
});

test('settings partition: bot save and global save never clobber each other', async () => {
  await saveSettings({ wa_bot_shop_hours: '7 AM to 10 PM' });
  let r = await api('/api/settings', { token: bearer });
  assert.equal(r.json.store_name, 'Test Pharmacy');
  assert.equal(r.json.wa_bot_shop_hours, '7 AM to 10 PM');
  await saveSettings({ store_name: 'Renamed Pharmacy' });
  r = await api('/api/settings', { token: bearer });
  assert.equal(Number(r.json.wa_bot_enabled), 1);
  assert.equal(r.json.wa_bot_shop_hours, '7 AM to 10 PM');
  await saveSettings({ store_name: 'Test Pharmacy', wa_bot_shop_hours: '6 AM to 11 PM, every day' });
});

test('model unavailable in VM falls back to template draft', async () => {
  // Fake model file exists, but the VM RAM gate (free headroom)
  // refuses to start it — exactly the shop-PC protection path.
  await saveSettings({ wa_bot_model_enabled: '1' });
  const r = await simulate('923009999991', 'Panadol Extra available hai? price kya hai?');
  assert.equal(r.decision, 'draft');
  assert.match(r.draft.draft_text, /Rs\. 25\.00/);
  assert.ok(['template', 'model_fallback', 'model'].includes(r.draft.source));
  await saveSettings({ wa_bot_model_enabled: '0' });
});

test('fake sidecar lifecycle: reword, invented number rejected by validator, idle kill, OCR preempt', async () => {
  const model = require('../src/services/whatsappBotModel');
  const bot = require('../src/services/whatsappBot');
  const lock = require('../src/services/localAiLock');
  const gateOk = () => ({ ok: true, reason: null });
  // ensureServer is called inside reword with the real gate; call it
  // directly with an injected gate, then reword reuses the server.
  await model.ensureServer({ ramGateFn: gateOk, timeoutMs: 15000 })
    .catch(async (e) => {
      // ensureServer signature may not accept ramGateFn in older shape;
      // surface the real error rather than hiding it.
      throw e;
    });
  assert.equal(model.isRunning(), true);
  assert.equal(lock.current(), 'whatsapp-bot');
  fs.writeFileSync(FAKE_MODE_FILE, 'good');
  const template = 'Panadol Extra is Available. Price: Rs. 25.00 per unit.';
  const good = await model.reword({
    template, language: 'roman_ur', facts: { protected_names: ['Panadol Extra'] },
  });
  assert.equal(bot.validateReword(template, good,
    { protected_names: ['Panadol Extra'] }).ok, true);
  fs.writeFileSync(FAKE_MODE_FILE, 'invent');
  const bad = await model.reword({
    template, language: 'en', facts: { protected_names: ['Panadol Extra'] },
  });
  assert.equal(bot.validateReword(template, bad,
    { protected_names: ['Panadol Extra'] }).ok, false);
  fs.writeFileSync(FAKE_MODE_FILE, 'good');
  // Smart OCR preempts chat: lock moves, chat sidecar dies.
  assert.equal(await lock.acquireWithPreempt('smart-ocr'), true);
  assert.equal(model.isRunning(), false);
  lock.release('smart-ocr');
  // Idle kill: start again, wait past the 500ms test idle window.
  await model.ensureServer({ ramGateFn: gateOk, timeoutMs: 15000 });
  assert.equal(model.isRunning(), true);
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(model.isRunning(), false);
  assert.equal(lock.current(), null);
});

test('real inbound event creates draft; audit trail is complete', async () => {
  const ev = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'message', provider_message_id: 'BOT-EVENT-1',
      remote_jid: '923001010101@s.whatsapp.net', phone: '923001010101',
      account_phone: '923000000001', direction: 'inbound',
      message_type: 'text', body: 'Panadol Extra available hai?',
      push_name: 'Customer', message_timestamp: 1796000100, status: 'received',
    },
  });
  assert.equal(ev.status, 200, JSON.stringify(ev.json));
  let found = null;
  for (let i = 0; i < 40 && !found; i++) {
    const r = await api('/api/whatsapp/bot/drafts?phone=923001010101', { token: bearer });
    found = (r.json.drafts || []).find((d) => d.provider_message_id === 'BOT-EVENT-1');
    if (!found) await new Promise((res) => setTimeout(res, 250));
  }
  assert.ok(found, 'inbound event must create a bot draft');
  assert.equal(found.intent, 'product');
  const audit = await api('/api/whatsapp/bot/audit?limit=200', { token: bearer });
  const events = new Set((audit.json.audit || []).map((a) => a.event));
  for (const e of ['draft_created', 'handoff_created', 'auto_sent',
    'draft_approved', 'draft_rejected', 'human_takeover', 'bot_resumed',
    'duplicate_ignored', 'rate_limited', 'kill_switch_on', 'business_gate_blocked']) {
    assert.ok(events.has(e), `audit missing ${e}`);
  }
  const status = await api('/api/whatsapp/bot/status', { token: bearer });
  assert.equal(status.json.business_ok, true);
  assert.equal(status.json.model.download_bytes, 1280835840);
});


test('conversational product inquiry: clarification number, follow-ups, misspelling, multi-product', async () => {
  const phone = '923010101010';
  const amb = await simulate(phone, 'Panadol available hai?');
  assert.ok(['clarification', 'auto_sent'].includes(amb.decision), amb.decision);
  assert.match(amb.draft.draft_text, /1\. Panadol/);
  assert.match(amb.draft.draft_text, /reply with the number|number likh/i);
  const chosen = await simulate(phone, '2');
  assert.equal(chosen.draft.intent, 'product');
  assert.match(chosen.draft.draft_text, /Available/);
  assert.match(chosen.draft.draft_text, /Rs\./);
  const price = await simulate(phone, 'price?');
  assert.match(price.draft.draft_text, /Price:/);
  const qty = await simulate(phone, '2 pack ka price?');
  assert.match(qty.draft.draft_text, /2 pack ka total/);

  const misspelled = await simulate('923010101011', 'Panadole Extra available hai? rate kya hai?');
  assert.equal(misspelled.draft.intent, 'product');
  assert.match(misspelled.draft.draft_text, /Panadol Extra Available hai/);
  assert.match(misspelled.draft.draft_text, /Rs\. 25\.00/);

  const multi = await simulate('923010101012',
    'Panadol Extra aur Brufen 400 available hai? dono ka price bata dein');
  assert.equal(multi.draft.intent, 'product');
  assert.match(multi.draft.draft_text, /Panadol Extra Available hai/);
  assert.match(multi.draft.draft_text, /Brufen 400 is waqt Not Available hai/);
  assert.match(multi.draft.draft_text, /Ibuprofen 400mg Tab/);
  assert.doesNotMatch(multi.draft.draft_text, /\b500\b.*stock|quantity.*500/i);
  const second = await simulate('923010101012', 'doosra wala');
  assert.match(second.draft.draft_text, /Brufen 400/);

  const urdu = await simulate('923010101013', 'Panadol 500mg Tab دستیاب ہے؟ قیمت کیا ہے؟');
  assert.equal(urdu.draft.language, 'ur');
  assert.match(urdu.draft.draft_text, /Panadol 500mg Tab/);
  assert.match(urdu.draft.draft_text, /5\.00/);
});

test('expired-only stock is Not Available; alternative and demand capture', async () => {
  const phone = '923010101014';
  const expired = await simulate(phone, 'Expiredonly 10mg Tab available hai? price kya hai?');
  assert.match(expired.draft.draft_text, /Not Available/);
  const demand = await simulate(phone, 'demand note kar dein');
  assert.equal(demand.draft.intent, 'product_demand');
  assert.equal(demand.draft.facts.demand_created, true);
  assert.match(demand.draft.draft_text, /demand note kar li gayi hai/);
  assert.match(demand.draft.draft_text, /wada nahi/);

  const brufen = await simulate('923010101015', 'Brufen 400 available hai?');
  assert.match(brufen.draft.draft_text, /Not Available/);
  assert.match(brufen.draft.draft_text, /Ibuprofen 400mg Tab/);
  assert.match(brufen.draft.draft_text, /suitable hai ya nahi/);
  const alt = await simulate('923010101015', 'koi alternative hai?');
  assert.match(alt.draft.draft_text, /Ibuprofen 400mg Tab/);
});

test('order request collects qty/name/address, never confirms', async () => {
  const phone = '923010101016';
  const start = await simulate(phone, 'Mujhe Panadol Extra chahiye, order karna hai');
  assert.equal(start.draft.intent, 'product_order');
  assert.match(start.draft.draft_text, /kitne chahiye/);
  const qty = await simulate(phone, '2 packs');
  assert.match(qty.draft.draft_text, /naam bata dein/);
  const details = await simulate(phone, 'Ali Raza, House 1 Main Bazaar Sillanwali');
  assert.equal(details.decision, 'handoff');
  assert.match(details.draft.draft_text, /order request note kar li gayi hai/);
  assert.match(details.draft.draft_text, /Panadol Extra — 2 packs/);
  assert.match(details.draft.draft_text, /Ali Raza/);
  assert.match(details.draft.draft_text, /confirm ya reserve nahi/);
  assert.equal(details.draft.facts.order_request_complete, true);
  assert.equal(details.simulated_sent.length, 0);

  const pickup = await simulate('923010101017',
    'I want to order 1 pack Panadol 500mg Tab');
  assert.match(pickup.draft.draft_text, /name|naam/i);
  const pickupDone = await simulate('923010101017', 'Sara, pickup');
  assert.equal(pickupDone.decision, 'handoff');
  assert.match(pickupDone.draft.draft_text, /pickup/);
  assert.match(pickupDone.draft.draft_text, /Nothing is confirmed/);
});

test('product cards: ambiguous Panadol list, approve sends interactive, tap resolves, duplicate tap ignored', async () => {
  const cards = require('../src/services/whatsappBotCards');
  // Unit: selection parsing for every Baileys tap shape + limits.
  assert.deepEqual(
    cards.parseCardSelection('kb1:abcdef0123:view:42'),
    { token: 'abcdef0123', action: 'view', product_id: 42,
      id: 'kb1:abcdef0123:view:42' });
  assert.equal(cards.parseCardSelection(
    { paramsJson: JSON.stringify({ id: 'kb1:abcdef0123:order:7' }) }).action,
  'order');
  assert.equal(cards.parseCardSelection(
    { selectedRowId: 'kb1:abcdef0123:alternative:9' }).product_id, 9);
  assert.equal(cards.parseCardSelection('hello'), null);

  const phone = '923010202020';
  const amb = await simulate(phone, 'Panadol available hai?');
  assert.ok(['clarification', 'auto_sent'].includes(amb.decision), amb.decision);
  const payload = amb.draft.facts.cards;
  assert.ok(payload, 'clarification draft carries cards');
  assert.equal(payload.mode, 'choose');
  assert.ok(payload.cards.length >= 2);
  for (const c of payload.cards) {
    assert.ok(c.availability === 'Available' || c.availability === 'Not Available');
    assert.match(c.price_text, /Rs\./);
    assert.ok(c.actions.some((a) => a.action === 'view'));
    assert.doesNotMatch(JSON.stringify(c), /"quantity"/);
  }
  const extra = payload.cards.find((c) => c.name === 'Panadol Extra');
  assert.equal(extra.has_image, true);
  assert.match(extra.image_preview_url, /\/storage\/uploads\/panadol-extra\.png/);
  assert.match(extra.card_image_preview_url, /wa-bot-cards\/full-/);
  const noImage = payload.cards.find((c) => c.name !== 'Panadol Extra');
  // No catalogue picture -> generated green name card, previewable.
  assert.equal(noImage.has_image, false);
  assert.equal(noImage.has_card_image, true);
  assert.match(noImage.card_image_preview_url, /wa-bot-cards\/full-/);
  // Native-flow shape + WhatsApp limits.
  const content = cards.toNativeFlowContent(payload);
  const btn = content.interactiveMessage.nativeFlowMessage.buttons[0];
  assert.equal(btn.name, 'single_select');
  const rows = JSON.parse(btn.buttonParamsJson).sections[0].rows;
  assert.equal(rows.length, payload.cards.length);
  for (const row of rows) {
    assert.ok(row.title.length <= 24, row.title);
    assert.ok(row.description.length <= 72, row.description);
    assert.match(row.id, /^kb1:[a-f0-9]+:view:\d+$/);
  }
  // Approve (unedited): elegant card images first, short tap prompt
  // last, no duplicate full text either side.
  const intBefore = stub.interactiveCalls.length;
  const imgBefore = stub.imageCalls.length;
  const eventsBefore = stub.events.length;
  const approved = await api(`/api/whatsapp/bot/drafts/${amb.draft.id}/approve`,
    { method: 'POST', token: bearer, body: {} });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(stub.interactiveCalls.length, intBefore + 1);
  assert.equal(stub.imageCalls.length,
    imgBefore + Math.min(payload.cards.length, 4));
  assert.deepEqual(stub.events.slice(eventsBefore),
    [...Array(Math.min(payload.cards.length, 4)).fill('image'),
      'interactive']);
  assert.ok(stub.imageCalls.at(-1).image_base64.length > 1000);
  assert.match(stub.imageCalls.at(-1).caption, /^\d+\. Panadol/);
  const sentPayload = stub.interactiveCalls.at(-1);
  assert.equal(sentPayload.cards.token, payload.token);
  assert.ok(sentPayload.content.interactiveMessage);
  assert.doesNotMatch(sentPayload.message, /Rs\.|1\. Panadol/);
  // Outbound card copied into media history so chat renders it,
  // and legacy wa-bot-cards rows still serve.
  {
    const db2 = new DatabaseSync(SQLITE_PATH);
    const row = db2.prepare(
      "SELECT media_path FROM whatsapp_messages WHERE message_type='image' ORDER BY id DESC LIMIT 1").get();
    assert.match(row.media_path, /^media\/\d{4}-\d{2}-\d{2}\/wa-card-full-/);
    const legacyDir = path.join(scratchDir, 'storage', 'wa-bot-cards');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'full-legacy-test.png'),
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64'));
    const ins = db2.prepare(`INSERT INTO whatsapp_messages
      (shop_id, provider_message_id, remote_jid, phone, direction,
       message_type, body, media_path, media_mime, media_size, media_name,
       message_timestamp, status)
      VALUES (1, 'LEGACY-CARD-1', '923010202020@s.whatsapp.net',
       '923010202020', 'outbound', 'image', 'card',
       'wa-bot-cards/full-legacy-test.png', 'image/png', 68,
       'full-legacy-test.png', 1766000000, 'read')`).run();
    db2.close();
    const mediaResp = await fetch(
      `http://127.0.0.1:${SERVER_PORT}/api/whatsapp/media/${ins.lastInsertRowid}`,
      { headers: { Authorization: `Bearer ${bearer}` } });
    assert.equal(mediaResp.status, 200);
    assert.equal(mediaResp.headers.get('content-type'), 'image/png');
  }

  // Customer taps Panadol Extra card -> full details + single card.
  const viewId = extra.actions.find((a) => a.action === 'view').id;
  const tapped = await simulate(phone, 'Panadol Extra', null,
    { selection_id: viewId });
  assert.equal(tapped.draft.intent, 'product');
  assert.match(tapped.draft.draft_text, /Panadol Extra Available hai/);
  assert.match(tapped.draft.draft_text, /Rs\. 25\.00 per unit, Rs\. 250\.00 per pack of 10/);
  assert.match(tapped.draft.draft_text, /12% OFF/);
  assert.equal(tapped.draft.facts.cards.cards.length, 1);
  assert.equal(tapped.draft.facts.card_click.action, 'view');
  const detailCard = tapped.draft.facts.cards.cards[0];
  assert.ok(detailCard.actions.some((a) => a.action === 'order'));

  // Same tap again (new provider id): duplicate, no new draft.
  const dup = await simulate(phone, 'Panadol Extra', null,
    { selection_id: viewId });
  assert.equal(dup.decision, 'duplicate_card_click');
  assert.equal(dup.draft, undefined);

  // Order button on the details card starts order collection.
  const orderId = detailCard.actions.find((a) => a.action === 'order').id;
  const order = await simulate(phone, 'Order request', null,
    { selection_id: orderId });
  assert.equal(order.draft.intent, 'product_order');
  assert.match(order.draft.draft_text, /kitne chahiye/);
  assert.equal(order.draft.facts.cards, undefined,
    'order-collection question carries no card loop');

  // Stale/foreign token never quotes a price.
  const stale = await simulate('923010202021', 'Panadol Extra', null,
    { selection_id: `kb1:0000000000:view:${extra.product_id}` });
  assert.ok(['clarification', 'auto_sent'].includes(stale.decision), stale.decision);
  assert.doesNotMatch(stale.draft.draft_text, /Rs\./);
});

test('single exact card, unavailable alternative cards, controlled has no card, Urdu labels', async () => {
  const single = await simulate('923010202022',
    'Do you have Panadol Extra? What is the price?');
  assert.equal(single.draft.facts.cards.cards.length, 1);
  assert.equal(single.draft.facts.cards.mode, 'details');
  assert.deepEqual(
    single.draft.facts.cards.cards[0].actions.map((a) => a.action),
    ['view', 'order']);
  const cards = require('../src/services/whatsappBotCards');
  const content = cards.toNativeFlowContent(single.draft.facts.cards);
  const btns = content.interactiveMessage.nativeFlowMessage.buttons;
  assert.ok(btns.every((b) => b.name === 'quick_reply'));
  assert.ok(btns.length <= 3);

  const brufen = await simulate('923010202023', 'Brufen 400 available hai?');
  const bcards = brufen.draft.facts.cards.cards;
  assert.equal(bcards[0].availability, 'Not Available');
  // No catalogue picture -> generated deep-green name card image.
  assert.equal(bcards[0].has_image, false);
  assert.equal(bcards[0].has_card_image, true);
  assert.match(bcards[0].card_image_path, /^wa-bot-cards\/full-/);
  assert.ok(bcards[0].actions.some((a) => a.action === 'alternative'));
  const altCard = bcards.find((c) => c.is_alternative);
  assert.ok(altCard, 'alternative rides as its own card');
  assert.match(altCard.name, /Ibuprofen 400mg Tab/);
  // Tap alternative button -> alternative details, no equivalence claim.
  const altId = bcards[0].actions.find((a) => a.action === 'alternative').id;
  const altTap = await simulate('923010202023', 'Alternative', null,
    { selection_id: altId });
  assert.match(altTap.draft.draft_text, /Ibuprofen 400mg Tab/);
  assert.match(altTap.draft.draft_text, /suitable hai ya nahi/);

  const controlled = await simulate('923010202024',
    'Tramadol 50mg available hai? price kya hai?');
  assert.equal(controlled.decision, 'handoff');
  assert.equal(controlled.draft.facts.cards, undefined);
  assert.doesNotMatch(controlled.draft.draft_text || '', /Rs\./);

  const urdu = await simulate('923010202025',
    'Panadol Extra دستیاب ہے؟ قیمت کیا ہے؟');
  assert.equal(urdu.draft.facts.cards.language, 'ur');
  assert.match(urdu.draft.facts.cards.cards[0].actions[0].label, /تفصیل/);
});

test('card image delivered without duplicate text; text fallback on image failure', async () => {
  // Approve path: stub refuses interactive -> text fallback sent.
  const amb = await simulate('923010202026', 'Panadol available hai?');
  assert.ok(amb.draft.facts.cards);
  const textBefore = stub.sendCalls;
  const imgBefore2 = stub.imageCalls.length;
  stub.interactiveFail = true;
  const approved = await api(`/api/whatsapp/bot/drafts/${amb.draft.id}/approve`,
    { method: 'POST', token: bearer, body: {} });
  stub.interactiveFail = false;
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.draft.status, 'approved_sent');
  assert.equal(stub.sendCalls, textBefore, 'card images carry facts, no duplicate text');
  assert.ok(stub.imageCalls.length > imgBefore2,
    'card images still delivered when buttons fail');
  const audit = await api('/api/whatsapp/bot/audit?limit=200', { token: bearer });
  assert.ok((audit.json.audit || []).some((a) => a.event === 'card_failed_card_delivered'));

  // Auto-send: complete single product + tick -> cards auto-sent.
  await saveSettings({ wa_bot_mode: 'auto', wa_bot_auto_product: '1' });
  const auto = await simulate('923010202027',
    'Panadol Extra available hai? price kya hai?');
  assert.equal(auto.decision, 'auto_sent');
  // Card image first (normal image, proven delivery), short tap
  // prompt second: no duplicate full text either side of the card.
  assert.equal(auto.simulated_sent.length, 2);
  assert.deepEqual(auto.simulated_sent.map((x) => x.channel),
    ['image', 'interactive']);
  assert.match(auto.simulated_sent[0].image.image_path, /^wa-bot-cards\/full-/);
  assert.equal(auto.simulated_sent[0].image.caption, 'Panadol Extra (pack of 10)');
  assert.doesNotMatch(auto.simulated_sent[1].message, /Rs\./);
  assert.ok(auto.simulated_sent[1].cards);
  // Clarification choices auto-send in auto mode + product tick.
  const clar = await simulate('923010202028', 'Panadol available hai?');
  assert.equal(clar.decision, 'auto_sent');
  assert.ok(clar.simulated_sent.length >= 2, 'choice cards sent');
  // Simulated interactive failure in auto mode -> text fallback.
  const fb = await simulate('923010202029',
    'Panadol Extra available hai? price kya hai?', null,
    { interactive_fail: true });
  assert.equal(fb.decision, 'auto_sent');
  assert.deepEqual(fb.simulated_sent.map((x) => x.channel),
    ['image'], 'buttons fail, card image delivered, no duplicate text');
  // Image failure: text + buttons still go, audit records it.
  const imgFb = await simulate('923010202034',
    'Panadol Extra available hai? price kya hai?', null,
    { image_fail: true });
  assert.equal(imgFb.decision, 'auto_sent');
  assert.deepEqual(imgFb.simulated_sent.map((x) => x.channel),
    ['text', 'interactive'], 'image fail -> full text fallback + buttons');
  assert.match(imgFb.simulated_sent[0].message, /Rs\. 25\.00/);
  const audit2 = await api('/api/whatsapp/bot/audit?limit=200', { token: bearer });
  assert.ok((audit2.json.audit || [])
    .some((a) => a.event === 'card_image_failed_text_fallback'));
  await saveSettings({ wa_bot_mode: 'draft', wa_bot_auto_product: '0' });
});

test('real-DB benchmark regressions: transposed misspelling, app/delivery precedence', async () => {
  const mis = await simulate('923010202030', 'panadlo extra available hai?');
  assert.match(mis.draft.draft_text, /Panadol Extra/);
  assert.match(mis.draft.draft_text, /Rs\. 25\.00/);
  const app = await simulate('923010202031',
    'App download link bhej dein, offer hai kya?');
  assert.equal(app.draft.intent, 'app_offer');
  const del = await simulate('923010202032', 'Do you offer home delivery?');
  assert.equal(del.draft.intent, 'delivery');
  const order = await simulate('923010202033',
    'Panadol Extra ghar bhej dein, order karna hai');
  assert.equal(order.draft.intent, 'product_order');
});

test('Febrile/Ferbrol syrup never picks M FER; syrup=suspension choices', async () => {
  for (const [phone, q] of [
    ['923010202040', 'Ferbrol syp available hai'],
    ['923010202041', 'Febrile syrup available hai?'],
    ['923010202042', 'Febrol syp available hai?'],
    ['923010202043', 'کیا Febrol syrup دستیاب ہے؟'],
  ]) {
    const r = await simulate(phone, q);
    assert.ok(['clarification', 'auto_sent'].includes(r.decision), q + ' ' + r.decision);
    assert.match(r.draft.draft_text, /FEBROL SUSPENSION 120MG/);
    assert.match(r.draft.draft_text, /FEBROL SUSPENSION DS 250MG/);
    assert.doesNotMatch(r.draft.draft_text, /M FER|Rs\. 270/);
  }
  const ds = await simulate('923010202044', 'Febrol DS syrup price?');
  assert.match(ds.draft.draft_text, /FEBROL SUSPENSION DS 250MG/);
  assert.match(ds.draft.draft_text, /Rs\. 95\.00/);
  const mfer = await simulate('923010202045', 'M Fer syp available hai?');
  assert.match(mfer.draft.draft_text, /M FER 12OML SYP/);
  assert.match(mfer.draft.draft_text, /Rs\. 270\.00/);
  const bet = await simulate('923010202046', 'Betnovate cream available hai?');
  assert.ok(['clarification', 'auto_sent'].includes(bet.decision));
  assert.match(bet.draft.draft_text, /BETNOVATE N CREAM/);
  assert.doesNotMatch(bet.draft.draft_text, /Rs\. 180/);
});

test('prescription photo: clear lines become cards, unclear/controlled/dosage go to pharmacist', async () => {
  // Default OFF: reading disabled until Malik enables it.
  const off = await simulate('923011111111', 'prescription bhej raha hun', null, {
    prescription_ocr_lines: [{ text: 'Panadol 500mg Tab', conf: 0.98 }],
  });
  assert.equal(off.decision, 'prescription_disabled');
  await saveSettings({ wa_bot_prescription_enabled: '1', wa_bot_mode: 'draft' });

  // Clear printed prescription: two exact medicines -> draft + cards,
  // exact prices, quantity as read, no stock quantity, no dispensing
  // confirmation.
  const clear = await simulate('923011111112', 'yeh meri prescription hai', null, {
    prescription_ocr_lines: [
      { text: 'City Clinic Sillanwali', conf: 0.97 },
      { text: 'Patient: Ali Raza Age 30', conf: 0.96 },
      { text: 'Panadol 500mg Tab x 20', conf: 0.98 },
      { text: 'Ibuprofen 400mg Tab', conf: 0.97 },
      { text: 'Dr. Ahmed MBBS', conf: 0.95 },
    ],
  });
  assert.equal(clear.decision, 'draft');
  assert.equal(clear.draft.intent, 'prescription_photo');
  assert.equal(clear.draft.facts.prescription.matched_count, 2);
  assert.equal(clear.draft.facts.prescription.needs_human, false);
  assert.match(clear.draft.draft_text, /Panadol 500mg Tab — Available\. Price: Rs\. 5\.00 per unit, Rs\. 50\.00 per pack of 10/);
  assert.match(clear.draft.draft_text, /Ibuprofen 400mg Tab — Available/);
  assert.match(clear.draft.draft_text, /pharmacist aap se har cheez confirm/);
  assert.doesNotMatch(clear.draft.draft_text, /valid prescription|dispensed|ready for pickup/i);
  assert.equal(clear.draft.facts.cards.cards.length, 2);
  assert.ok(clear.draft.facts.cards.cards.every((c) => c.price_text));
  const qtyLine = clear.draft.facts.prescription.lines
    .find((l) => l.product_name === 'Panadol 500mg Tab');
  assert.equal(qtyLine.quantity, 20);
  assert.equal(clear.simulated_sent.length, 0);

  // Ambiguous strength: pharmacist handoff, customer text quotes
  // nothing, candidate cards wait in the draft.
  const amb = await simulate('923011111113', 'prescription', null, {
    prescription_ocr_lines: [{ text: 'Panadol Tab', conf: 0.97 }],
  });
  assert.equal(amb.decision, 'handoff');
  assert.equal(amb.draft.status, 'handoff');
  assert.ok(amb.draft.facts.prescription.reasons.includes('ambiguous_line'));
  assert.doesNotMatch(amb.draft.draft_text, /Rs\.|Price/);
  assert.ok(amb.draft.facts.cards.cards.length >= 2);

  // Unknown medicine: never invented, handoff, no card for it.
  const unknown = await simulate('923011111114', '', null, {
    prescription_ocr_lines: [
      { text: 'Panadol 500mg Tab', conf: 0.98 },
      { text: 'Zyloprimax 999mg Tab', conf: 0.97 },
    ],
  });
  assert.equal(unknown.decision, 'handoff');
  assert.ok(unknown.draft.facts.prescription.reasons.includes('unknown_medicine'));
  assert.doesNotMatch(unknown.draft.draft_text, /Zyloprimax|Rs\./);
  assert.equal(unknown.draft.facts.cards.cards.length, 1);

  // Controlled medicine: handoff, never quoted, no card.
  const controlled = await simulate('923011111115', '', null, {
    prescription_ocr_lines: [
      { text: 'Panadol 500mg Tab', conf: 0.98 },
      { text: 'Tramadol 50mg', conf: 0.98 },
    ],
  });
  assert.equal(controlled.decision, 'handoff');
  assert.ok(controlled.draft.facts.prescription.reasons.includes('controlled_medicine'));
  assert.doesNotMatch(controlled.draft.draft_text, /Tramadol|Rs\./);
  assert.ok(controlled.draft.facts.cards.cards
    .every((c) => c.name !== 'Tramadol 50mg'));

  // Dosage instruction: pharmacist checks, no quote in draft text.
  const dosage = await simulate('923011111116', 'parchi bhej di hai', null, {
    prescription_ocr_lines: [
      { text: 'Panadol 500mg Tab 1+0+1 for 5 days', conf: 0.98 },
    ],
  });
  assert.equal(dosage.decision, 'handoff');
  assert.ok(dosage.draft.facts.prescription.reasons.includes('dosage_instruction'));
  assert.doesNotMatch(dosage.draft.draft_text, /Rs\.|1\+0\+1/);

  // Unreadable / handwriting-like: handoff, nothing invented.
  const unreadable = await simulate('923011111117', '', null, {
    prescription_ocr_lines: [
      { text: 'Pnadl 5OOmg tb', conf: 0.41 },
      { text: 'Brufn 4OO', conf: 0.38 },
    ],
  });
  assert.equal(unreadable.decision, 'handoff');
  assert.ok(unreadable.draft.facts.prescription.reasons.includes('unreadable_line'));
  assert.equal(unreadable.draft.facts.prescription.matched_count, 0);
  assert.doesNotMatch(unreadable.draft.draft_text, /Rs\.|Panadol|Brufen/);

  // Duplicate prescription delivery ignored once.
  const dup1 = await simulate('923011111118', '', 'rx-dup-1', {
    prescription_ocr_lines: [{ text: 'Panadol 500mg Tab', conf: 0.98 }],
  });
  const dup2 = await simulate('923011111118', '', 'rx-dup-1', {
    prescription_ocr_lines: [{ text: 'Panadol 500mg Tab', conf: 0.98 }],
  });
  assert.equal(dup2.decision, 'duplicate');
  assert.equal(dup2.draft.id, dup1.draft.id);
});

test('prescription pharmacist edit + approve releases cards; auto gates strict', async () => {
  // Ambiguous line -> pharmacist picks candidate -> draft clears ->
  // approve sends list + cards through the stub.
  const amb = await simulate('923011111121', 'prescription hai', null, {
    prescription_ocr_lines: [{ text: 'Panadol Tab', conf: 0.97 }],
  });
  assert.equal(amb.draft.status, 'handoff');
  const lineIdx = amb.draft.facts.prescription.lines
    .findIndex((l) => l.status === 'ambiguous');
  const cand = amb.draft.facts.prescription.lines[lineIdx].candidates
    .find((c) => c.product_name === 'Panadol 500mg Tab');
  assert.ok(cand);
  const edited = await api(
    `/api/whatsapp/bot/drafts/${amb.draft.id}/prescription-lines`,
    { method: 'POST', token: bearer,
      body: { lines: [{ index: lineIdx, product_id: cand.product_id }] } });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.draft.status, 'pending');
  assert.equal(edited.json.draft.facts.prescription.needs_human, false);
  const sendsBefore = stub.interactiveCalls.length;
  const approved = await api(
    `/api/whatsapp/bot/drafts/${amb.draft.id}/approve`,
    { method: 'POST', token: bearer, body: {} });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.draft.status, 'approved_sent');
  assert.match(approved.json.draft.final_text, /Panadol 500mg Tab/);
  assert.ok(stub.interactiveCalls.length > sendsBefore);

  // Auto mode + auto-prescription tick: clear prescription
  // auto-sends cards; dosage prescription only auto-acks and waits.
  await saveSettings({
    wa_bot_mode: 'auto', wa_bot_auto_prescription: '1',
  });
  const auto = await simulate('923011111122', '', null, {
    prescription_ocr_lines: [
      { text: 'Panadol 500mg Tab', conf: 0.98 },
      { text: 'Ibuprofen 400mg Tab', conf: 0.97 },
    ],
  });
  assert.equal(auto.decision, 'auto_sent');
  assert.deepEqual(auto.simulated_sent.map((x) => x.channel),
    ['image', 'image', 'interactive']);
  assert.ok(auto.simulated_sent.at(-1).cards);
  const autoDosage = await simulate('923011111123', '', null, {
    prescription_ocr_lines: [
      { text: 'Panadol 500mg Tab BD for 3 days', conf: 0.98 },
    ],
  });
  assert.equal(autoDosage.decision, 'handoff');
  assert.equal(autoDosage.simulated_sent.length, 1);
  assert.equal(autoDosage.simulated_sent[0].cards, null);
  assert.match(autoDosage.simulated_sent[0].message, /prescription photo/);
  assert.doesNotMatch(autoDosage.simulated_sent[0].message, /Rs\.|Panadol/);
  await saveSettings({
    wa_bot_mode: 'draft', wa_bot_auto_prescription: '0',
    wa_bot_prescription_enabled: '0',
  });
});

test('voice notes: clear transcript answers like text, unclear/medical hand off, auto gates strict', async () => {
  // Default OFF: voice note is ignored (no draft) until ticked.
  const off = await simulate('923011111130', '', null, {
    voice_transcript: 'Panadol Extra available hai? Price kya hai?',
    voice_confidence: 0.92,
  });
  assert.equal(off.decision, 'voice_disabled');

  await saveSettings({ wa_bot_voice_enabled: '1', wa_bot_mode: 'draft' });
  // Clear Roman Urdu voice note -> same product draft + cards.
  const clear = await simulate('923011111131', '', null, {
    voice_transcript: 'Panadol Extra available hai? Price kya hai?',
    voice_confidence: 0.92,
  });
  assert.equal(clear.decision, 'draft', JSON.stringify(clear));
  assert.match(clear.draft.incoming_text, /^\[Voice note\] Panadol Extra/);
  assert.equal(clear.draft.facts.voice.confidence, 0.92);
  assert.match(clear.draft.draft_text, /Panadol Extra/);

  // Febrol voice note (misheard spelling) -> clarification choices,
  // never a confident wrong quote.
  const feb = await simulate('923011111132', '', null, {
    voice_transcript: 'Ferbrol syp available hai?',
    voice_confidence: 0.88,
  });
  assert.ok(['clarification', 'draft', 'handoff'].includes(feb.decision));
  assert.doesNotMatch(feb.draft.draft_text || '', /M FER|270/);

  // Unclear/noisy transcript -> person must help, no product quote.
  const unclear = await simulate('923011111133', '', null, {
    voice_transcript: 'hmm aaah woh wali',
    voice_confidence: 0.21,
  });
  assert.equal(unclear.decision, 'handoff');
  assert.equal(unclear.draft.intent, 'voice_note');
  assert.equal(unclear.draft.facts.voice.unclear, true);
  assert.doesNotMatch(unclear.draft.draft_text || '', /Rs\.|Panadol/);

  // Malik exact mishearing: "rising 20mg capsule" -> phonetic
  // clarification choices incl RISEK, never confident wrong quote.
  const rising = await simulate('923012121212', '', null, {
    voice_transcript: 'Do you have rising 20 mg capsule available?',
    voice_confidence: 0.62,
  });
  assert.ok(['clarification', 'auto_sent'].includes(rising.decision), rising.decision);
  assert.match(rising.draft.draft_text, /RISEK CAPSULE 20MG/);
  // Punjabi Roman inquiry intent.
  assert.equal(require('../src/services/whatsappBot').classifyIntent('Panadol Extra kinne di hai?').intent, 'product');
  assert.equal(require('../src/services/whatsappBot').classifyIntent('Febrol syrup chahidi hai, mil jayegi?').intent, 'product');
  // Medical voice note -> handoff even when heard clearly.
  const medical = await simulate('923011111134', '', null, {
    voice_transcript: 'Mujhe bukhar hai, kaunsi dawai lun aur kitni khurak?',
    voice_confidence: 0.95,
  });
  assert.equal(medical.decision, 'handoff');

  // Auto mode + product tick but NO voice tick: draft only.
  await saveSettings({
    wa_bot_mode: 'auto', wa_bot_auto_product: '1', wa_bot_auto_voice: '0',
  });
  const draftOnly = await simulate('923011111135', '', null, {
    voice_transcript: 'Panadol Extra available hai? Price kya hai?',
    voice_confidence: 0.92,
  });
  assert.equal(draftOnly.decision, 'draft');
  assert.equal(draftOnly.simulated_sent.length, 0);

  // Voice tick ON + clear transcript: auto-sends card flow.
  await saveSettings({ wa_bot_auto_voice: '1' });
  const auto = await simulate('923011111136', '', null, {
    voice_transcript: 'Panadol Extra available hai? Price kya hai?',
    voice_confidence: 0.92,
  });
  assert.equal(auto.decision, 'auto_sent', JSON.stringify(auto));
  assert.ok(auto.simulated_sent.length >= 1);

  // Voice tick ON but low-ish confidence (0.5): never auto.
  const lowConf = await simulate('923011111137', '', null, {
    voice_transcript: 'Panadol Extra available hai? Price kya hai?',
    voice_confidence: 0.5,
  });
  assert.notEqual(lowConf.decision, 'auto_sent');

  await saveSettings({
    wa_bot_mode: 'draft', wa_bot_auto_product: '0',
    wa_bot_voice_enabled: '0', wa_bot_auto_voice: '0',
  });
});

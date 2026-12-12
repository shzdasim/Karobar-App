// Multi-terminal concurrency load-test harness — Phase 0 task 0.1 baseline rig.
//
// Boots the real server (child process) against a DISPOSABLE copy of a seed
// SQLite DB, seeds TEST-only parties/products/users into the copy, then drives
// N simulated terminals (each its own user account, because login currently
// revokes that user's prior tokens) through a randomised mixed workload plus
// deterministic concurrency probes. No production code is touched; the seed DB
// is only ever read (copied), never written.
//
// Usage (from repo root):
//   node server/tests/load/multi-terminal-load.mjs \
//     --terminals 3 --duration 600 \
//     --seed-db ~/workspace/karobar-test-report/sqlite/karobar-real-num.sqlite \
//     --out ~/workspace/karobar-test-report/load/run-3term.json [--probes] [--keep]
//
// Options:
//   --terminals N     simulated counters (default 3)
//   --duration SEC    mixed-workload seconds (default 180; 0 = probes only)
//   --seed-db PATH    source DB to copy (required; copied, -wal/-shm deleted)
//   --workdir PATH    scratch dir (default: mkdtemp under os.tmpdir())
//   --port N          server port (default: random free-ish 35xx)
//   --probes          run deterministic probes a–e before the mixed workload
//   --report PATH     report endpoint hammered throughout
//                     (default /api/reports/current-stock/pdf — inventory-valuation PDF, the
//                     heaviest report measured on the real-data copy: ~430 ms idle
//                     vs ~130 ms cost-of-sale full-range, ~110 ms net-profit)
//   --no-report       disable the background report loop
//   --report-pause MS pause between report runs (default 50 = back-to-back worst case)
//   --think-min MS / --think-max MS   per-terminal think time (default 200/1200)
//   --seed N          RNG seed (default 42) — workload is reproducible
//   --out PATH        write JSON results here (also printed to stdout)
//   --keep            keep scratch dir (DB + server log) after the run
//
// Workload per terminal (weighted random, think-time between ops):
//   sale-invoice create (5 items, cash/credit mix), customer payment,
//   purchase invoice (cash), sale return (own recent invoice, cash refund),
//   drawer payout/deposit, product search.
// Throughout: one long report loop + a WhatsApp-ingestion stub that writes
// whatsapp_messages rows directly into the scratch DB (mimicking the sidecar
// ingestion insert; the real sidecar is disabled via whatsapp_enabled=0 in
// the scratch copy so nothing touches a real phone/session), a /api/system/version
// health probe every 100 ms (event-loop stall proxy: latency while the report
// is in flight vs not), and server CPU/RAM + WAL size sampling via /proc.
//
// Post-run integrity (direct DB reads on the scratch copy): invoice-number
// uniqueness/contiguity for harness-created sales, TEST product stock exactness
// vs tracked movements, batch quantities, drawer mirror count vs cash
// account-transaction count, drawer expected = Cash in Hand, cash balance
// delta vs tracked money, TEST customer/supplier payment+invoice sums vs
// tracked, WhatsApp stub rows landed. Exit code 0 only if no correctness
// failure and no 5xx; latency criteria are reported, not enforced here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// ---------- args ----------
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    if (['probes', 'no-report', 'keep'].includes(k)) args[k] = true;
    else args[k] = process.argv[++i];
  }
}
const TERMINALS = Number(args.terminals || 3);
const DURATION_S = Number(args.duration ?? 180);
const SEED_DB = args['seed-db'] ? path.resolve(args['seed-db'].replace(/^~/, os.homedir())) : null;
const PORT = Number(args.port || (3500 + Math.floor(Math.random() * 400)));
const THINK_MIN = Number(args['think-min'] ?? 200);
const THINK_MAX = Number(args['think-max'] ?? 1200);
const REPORT_PATH = args['no-report'] ? null
  : (args.report || '/api/reports/current-stock/pdf');
const BASE = `http://127.0.0.1:${PORT}`;
if (!SEED_DB || !fs.existsSync(SEED_DB)) { console.error('--seed-db PATH (existing file) is required'); process.exit(2); }

// Deterministic RNG (mulberry32) so a run is reproducible from --seed.
let rngState = Number(args.seed || 42) >>> 0;
const rnd = () => { rngState |= 0; rngState = (rngState + 0x6D2B79F5) | 0; let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (n) => Math.round(n * 100) / 100;

// ---------- scratch DB ----------
const workdir = args.workdir ? path.resolve(args.workdir.replace(/^~/, os.homedir()))
  : fs.mkdtempSync(path.join(os.tmpdir(), `karobar-load-${process.pid}-`));
fs.mkdirSync(workdir, { recursive: true });
const DB_PATH = path.join(workdir, 'karobar-load.sqlite');
fs.copyFileSync(SEED_DB, DB_PATH);
for (const suf of ['-wal', '-shm']) { try { fs.unlinkSync(DB_PATH + suf); } catch { /* absent */ } }
console.log(`[load] scratch ${workdir} db=${DB_PATH} port=${PORT} terminals=${TERMINALS} duration=${DURATION_S}s probes=${!!args.probes}`);

// ---------- seed TEST fixtures into the copy ----------
const RUN_TAG = `LOAD${Date.now().toString(36).toUpperCase()}`;
const seed = new DatabaseSync(DB_PATH);
seed.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
const q1 = (sql, ...p) => seed.prepare(sql).get(...p);
const qa = (sql, ...p) => seed.prepare(sql).all(...p);
const run = (sql, ...p) => seed.prepare(sql).run(...p);

// Real sidecar must never start against a copy: disable WhatsApp in scratch.
try { run('UPDATE settings SET whatsapp_enabled = 0'); } catch { /* column absent */ }
// Close any drawer session left open in the copy so we open our own clean one.
run("UPDATE cash_drawer_sessions SET status='closed', closed_at=datetime('now') WHERE status='open'");

const admin = q1("SELECT id, password FROM users WHERE email='admin@example.com'");
if (!admin) { console.error('seed DB has no admin@example.com'); process.exit(2); }
const adminRoles = qa('SELECT role_id, model_type FROM model_has_roles WHERE model_id = ?', admin.id);

// One user per terminal (+1 report/health user): kept from the 0.1
// baseline (login used to revoke prior tokens; since 0.2 terminals may
// share an account, but per-terminal users keep attribution readable).
const terminalUsers = [];
for (let i = 0; i < TERMINALS + 1; i++) {
  const email = `load-term${i}@karobar.test`;
  run("DELETE FROM users WHERE email = ?", email);
  const ins = run("INSERT INTO users (name, email, password, status) VALUES (?, ?, ?, 'active')",
    `TEST LOAD TERMINAL ${i}`, email, admin.password);
  const uid = Number(ins.lastInsertRowid);
  for (const r of adminRoles) {
    run('INSERT OR IGNORE INTO model_has_roles (role_id, model_type, model_id) VALUES (?, ?, ?)', r.role_id, r.model_type, uid);
  }
  terminalUsers.push({ id: uid, email });
}

run("INSERT INTO customers (name, phone, credit_limit, credit_days, credit_status) VALUES (?, '03009990001', 100000000, 365, 'active')", `TEST ${RUN_TAG} CUSTOMER`);
const customerId = Number(q1('SELECT id FROM customers WHERE name = ?', `TEST ${RUN_TAG} CUSTOMER`).id);
run("INSERT INTO suppliers (name, phone) VALUES (?, '03009990002')", `TEST ${RUN_TAG} SUPPLIER`);
const supplierId = Number(q1('SELECT id FROM suppliers WHERE name = ?', `TEST ${RUN_TAG} SUPPLIER`).id);
const catId = Number(q1('SELECT id FROM categories ORDER BY id LIMIT 1').id);
const brandId = Number(q1('SELECT id FROM brands ORDER BY id LIMIT 1').id);

// 20 mix products, deep stock, no batches (unbatched sale path), pack 10.
const MIX_PRODUCTS = [];
for (let i = 0; i < 20; i++) {
  const code = `${RUN_TAG}-P${i}`;
  run(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price,
         unit_purchase_price, unit_sale_price, avg_price, category_id, brand_id, barcode)
       VALUES (?, ?, 10, 1000000, 100, 150, 10, 15, 10, ?, ?, ?)`,
    code, `TEST ${RUN_TAG} PRODUCT ${i}`, catId, brandId, `99${RUN_TAG}${i}`.slice(0, 20));
  MIX_PRODUCTS.push(Number(q1('SELECT id FROM products WHERE product_code = ?', code).id));
}
// Probe product: exactly 1 pack (10 units) in earliest-expiry batch, 100 units later.
run(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price,
       unit_purchase_price, unit_sale_price, avg_price, category_id, brand_id, barcode)
     VALUES (?, ?, 10, 110, 100, 150, 10, 15, 10, ?, ?, ?)`,
  `${RUN_TAG}-PROBE`, `TEST ${RUN_TAG} PROBE PRODUCT`, catId, brandId, `98${RUN_TAG}`.slice(0, 20));
const probeProductId = Number(q1('SELECT id FROM products WHERE product_code = ?', `${RUN_TAG}-PROBE`).id);
run("INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_purchase_price, unit_purchase_price, pack_sale_price, unit_sale_price) VALUES (?, 'LOAD-EARLY', '2027-01-01', 10, 100, 10, 150, 15)", probeProductId);
run("INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_purchase_price, unit_purchase_price, pack_sale_price, unit_sale_price) VALUES (?, 'LOAD-LATE', '2028-01-01', 100, 100, 10, 150, 15)", probeProductId);

const cashAcct = q1("SELECT id, current_balance FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1");
const baseline = {
  cashBalance: Number(cashAcct.current_balance),
  cashAccountId: Number(cashAcct.id),
  maxSaleId: Number(q1('SELECT COALESCE(MAX(id),0) m FROM sale_invoices').m),
  accountTxnCount: Number(q1('SELECT COUNT(*) c FROM account_transactions WHERE account_id = ?', cashAcct.id).c),
  whatsappCount: Number(q1('SELECT COUNT(*) c FROM whatsapp_messages').c),
  productQty: Object.fromEntries(MIX_PRODUCTS.map((id) => [id, 1000000])),
};
seed.close();

// Phase 0.2/0.3: the seed copy may predate the latest migrations (login
// now writes personal_access_tokens.terminal_id etc.) — migrate the
// scratch copy exactly like the installer does before booting.
execFileSync('node', ['server/src/migrate.js'], {
  cwd: REPO_ROOT,
  env: { ...process.env, DB_DRIVER: 'sqlite', SQLITE_PATH: DB_PATH },
  stdio: 'pipe',
});

// ---------- boot server ----------
const serverLog = fs.createWriteStream(path.join(workdir, 'server.log'));
const env = { ...process.env, DB_DRIVER: 'sqlite', SQLITE_PATH: DB_PATH, PORT: String(PORT),
  KAROBAR_STORAGE_DIR: path.join(workdir, 'storage'), no_proxy: '127.0.0.1,localhost', NO_PROXY: '127.0.0.1,localhost' };
delete env.BOOKER_FIREBASE_KEY_PATH;
const server = spawn('node', ['server/src/index.js'], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
server.stdout.pipe(serverLog); server.stderr.pipe(serverLog);
let serverExited = null;
server.on('exit', (code, sig) => { serverExited = { code, sig }; });

async function waitBoot() {
  const t0 = Date.now();
  for (;;) {
    if (serverExited) throw new Error(`server exited during boot ${JSON.stringify(serverExited)} — see ${workdir}/server.log`);
    try { const r = await fetch(`${BASE}/api/system/version`); if (r.ok) return; } catch { /* not up */ }
    if (Date.now() - t0 > 60000) throw new Error('server boot timeout');
    await sleep(250);
  }
}

// ---------- HTTP client + metrics ----------
const metrics = []; // {op, ms, status, terminal, t0}
const errors = [];  // {op, status, body, terminal}
function record(op, terminal, t0, status, bodyText) {
  const ms = performance.now() - t0;
  metrics.push({ op, terminal, ms, status, t0 });
  if (status >= 400) errors.push({ op, terminal, status, body: String(bodyText || '').slice(0, 300) });
  return ms;
}
async function api(token, op, terminal, method, pathname, body) {
  const t0 = performance.now();
  try {
    const resp = await fetch(BASE + pathname, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await resp.text();
    let json = null; try { json = JSON.parse(text); } catch { /* html */ }
    record(op, terminal, t0, resp.status, text);
    return { status: resp.status, json, text };
  } catch (e) {
    record(op, terminal, t0, 0, e.message);
    return { status: 0, json: null, text: e.message };
  }
}
async function login(email) {
  const r = await fetch(`${BASE}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'password' }) });
  const j = await r.json().catch(() => ({}));
  if (r.status !== 200 || !j.token) throw new Error(`login ${email} -> ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  return j.token;
}

// Tracked expected movements (only counted on 2xx).
const tracked = {
  cashDelta: 0, saleCount: 0, saleTotal: 0, creditSaleTotal: 0, cashSaleReceived: 0,
  customerPayments: 0, customerPaymentCount: 0, purchaseTotal: 0, purchaseCount: 0,
  returnTotal: 0, returnCount: 0, drawerIn: 0, drawerOut: 0, drawerOps: 0,
  productDelta: Object.fromEntries(MIX_PRODUCTS.map((id) => [id, 0])),
  whatsappStub: 0, postedNumbers: [],
};
const DATE = '2026-12-12';
let seq = 0;
const uniq = () => `${RUN_TAG}-${++seq}-${Math.floor(rnd() * 1e9)}`;

function salePayload(items, credit) {
  const total = r2(items.reduce((s, i) => s + i.quantity * i.price, 0));
  return {
    invoice_type: credit ? 'credit' : 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: DATE, payment_method: 'cash',
    gross_amount: total, total, total_receive: credit ? 0 : total,
    idempotency_key: uniq(), items,
  };
}
const mixItems = (n = 5) => {
  const ids = [...MIX_PRODUCTS].sort(() => rnd() - 0.5).slice(0, n);
  return ids.map((id) => ({ product_id: id, pack_size: 10, quantity: 1 + Math.floor(rnd() * 3), price: 15, sub_total: 0 }))
    .map((i) => ({ ...i, sub_total: i.quantity * i.price }));
};

async function doSale(term, credit) {
  const items = mixItems(5);
  const body = salePayload(items, credit);
  const r = await api(term.token, credit ? 'sale_credit' : 'sale_cash', term.idx, 'POST', '/api/sale-invoices', body);
  if (r.status === 201) {
    tracked.saleCount++; tracked.saleTotal = r2(tracked.saleTotal + body.total);
    if (credit) tracked.creditSaleTotal = r2(tracked.creditSaleTotal + body.total);
    else { tracked.cashSaleReceived = r2(tracked.cashSaleReceived + body.total); tracked.cashDelta = r2(tracked.cashDelta + body.total); }
    for (const i of items) tracked.productDelta[i.product_id] -= i.quantity;
    const inv = r.json?.invoice || r.json;
    if (inv?.posted_number) tracked.postedNumbers.push(inv.posted_number);
    term.recentSales.push({ id: inv?.id, items });
    if (term.recentSales.length > 20) term.recentSales.shift();
  }
  return r;
}
async function doCustomerPayment(term) {
  const amount = 50 + Math.floor(rnd() * 20) * 10;
  const r = await api(term.token, 'customer_payment', term.idx, 'POST', '/api/payments',
    { party_type: 'customer', party_id: customerId, amount, payment_date: DATE, payment_method: 'cash', idempotency_key: uniq() });
  if (r.status === 201) { tracked.customerPayments = r2(tracked.customerPayments + amount); tracked.customerPaymentCount++; tracked.cashDelta = r2(tracked.cashDelta + amount); }
  return r;
}
async function doPurchase(term) {
  const pid = pick(MIX_PRODUCTS);
  const packs = 1 + Math.floor(rnd() * 3);
  const amount = packs * 100;
  const r = await api(term.token, 'purchase_invoice', term.idx, 'POST', '/api/purchase-invoices', {
    supplier_id: supplierId, invoice_number: `SUP-${uniq()}`, posted_date: DATE,
    invoice_amount: amount, total_amount: amount, total_paid: amount,
    invoice_type: 'debit', payment_method: 'cash',
    items: [{ product_id: pid, batch: `LOAD-B${Math.floor(rnd() * 5)}`, expiry: '2028-06-01',
      pack_quantity: packs, pack_size: 10, unit_quantity: packs * 10,
      pack_purchase_price: 100, unit_purchase_price: 10, pack_sale_price: 150, unit_sale_price: 15,
      margin: 50, sub_total: amount, avg_price: 10, quantity: packs * 10 }],
  });
  if (r.status === 201) { tracked.purchaseTotal = r2(tracked.purchaseTotal + amount); tracked.purchaseCount++; tracked.cashDelta = r2(tracked.cashDelta - amount); tracked.productDelta[pid] += packs * 10; }
  return r;
}
async function doSaleReturn(term) {
  const src = term.recentSales[term.recentSales.length - 1];
  if (!src?.id) return doSale(term, false);
  const item = src.items[0];
  const r = await api(term.token, 'sale_return', term.idx, 'POST', '/api/sale-returns', {
    customer_id: customerId, sale_invoice_id: src.id, date: DATE,
    settlement_mode: 'cash_refund', payment_method: 'cash',
    items: [{ product_id: item.product_id, unit_return_quantity: 1, unit_sale_price: 15 }],
  });
  if (r.status === 201) {
    tracked.returnTotal = r2(tracked.returnTotal + 15); tracked.returnCount++;
    tracked.cashDelta = r2(tracked.cashDelta - 15); tracked.productDelta[item.product_id] += 1;
    term.recentSales.pop(); // don't return the same invoice twice in the mix
  }
  return r;
}
async function doDrawer(term) {
  const out = rnd() < 0.5;
  const amount = 10 + Math.floor(rnd() * 9) * 10;
  const r = await api(term.token, out ? 'drawer_out' : 'drawer_in', term.idx, 'POST', '/api/cash-drawer/transaction',
    { type: out ? 'cash_out' : 'cash_in', amount, notes: `TEST ${RUN_TAG} drawer` });
  if (r.status === 200 || r.status === 201) {
    tracked.drawerOps++;
    if (out) { tracked.drawerOut = r2(tracked.drawerOut + amount); tracked.cashDelta = r2(tracked.cashDelta - amount); }
    else { tracked.drawerIn = r2(tracked.drawerIn + amount); tracked.cashDelta = r2(tracked.cashDelta + amount); }
  }
  return r;
}
async function doSearch(term) {
  const q = encodeURIComponent(`TEST ${RUN_TAG} PRODUCT ${Math.floor(rnd() * 20)}`);
  return api(term.token, 'product_search', term.idx, 'GET', `/api/products/search?q=${q}&limit=30`);
}

// ---------- background loops ----------
let stopFlag = false;
const reportWindows = []; // {t0, t1} performance.now() spans where report in flight
async function reportLoop(token) {
  while (!stopFlag) {
    const t0 = performance.now();
    const r = await api(token, 'report', -1, 'GET', REPORT_PATH);
    reportWindows.push({ t0, t1: performance.now(), status: r.status });
    await sleep(Number(args['report-pause'] ?? 50));
  }
}
const healthSamples = [];
async function healthLoop() {
  while (!stopFlag) {
    const t0 = performance.now();
    try { const r = await fetch(`${BASE}/api/system/version`); await r.text(); healthSamples.push({ t0, ms: performance.now() - t0, status: r.status }); }
    catch (e) { healthSamples.push({ t0, ms: performance.now() - t0, status: 0 }); }
    await sleep(100);
  }
}
// WhatsApp ingestion stub: direct whatsapp_messages inserts into scratch DB
// (mimics sidecar ingestion write; stated in results). Separate connection,
// WAL + busy_timeout, like an external writer contending for the DB file.
async function whatsappStubLoop() {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  const ins = db.prepare(`INSERT OR IGNORE INTO whatsapp_messages
    (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source)
    VALUES (1, ?, '923009990001@s.whatsapp.net', '923009990001', 'inbound', 'text', ?, ?, 'received', 'live')`);
  while (!stopFlag) {
    try { ins.run(`load-stub-${uniq()}`, `TEST ${RUN_TAG} whatsapp stub`, Math.floor(Date.now() / 1000)); tracked.whatsappStub++; }
    catch (e) { errors.push({ op: 'whatsapp_stub', terminal: -2, status: 0, body: e.message }); }
    await sleep(700);
  }
  db.close();
}
const resourceSamples = [];
async function resourceLoop() {
  let lastCpu = null; let lastT = null;
  while (!stopFlag) {
    try {
      const stat = fs.readFileSync(`/proc/${server.pid}/stat`, 'utf8').split(' ');
      const ticks = Number(stat[13]) + Number(stat[14]); // utime+stime (100 Hz)
      const status = fs.readFileSync(`/proc/${server.pid}/status`, 'utf8');
      const rssKb = Number((status.match(/VmRSS:\s+(\d+) kB/) || [])[1] || 0);
      const now = Date.now();
      const cpuPct = (lastCpu !== null && now > lastT) ? ((ticks - lastCpu) / 100) / ((now - lastT) / 1000) * 100 : null;
      lastCpu = ticks; lastT = now;
      let wal = 0; try { wal = fs.statSync(DB_PATH + '-wal').size; } catch { /* none */ }
      resourceSamples.push({ t: now, cpuPct: cpuPct === null ? null : r2(cpuPct), rssMb: r2(rssKb / 1024), walBytes: wal });
    } catch { /* server gone */ }
    await sleep(2000);
  }
}

// ---------- probes ----------
const probeResults = {};
async function probes(terms) {
  const N = terms.length;
  // (e) burst first (clean sequence): all terminals save in the same instant.
  {
    const rs = await Promise.all(terms.map((t) => doSale(t, false)));
    const nums = rs.map((r) => (r.json?.invoice || r.json)?.posted_number).filter(Boolean);
    probeResults.burst = { statuses: rs.map((r) => r.status), postedNumbers: nums,
      unique: new Set(nums).size === nums.length && nums.length === N };
  }
  // (a) last-pack race: 1 pack (10u) in LOAD-EARLY; every terminal sells 10u
  // explicitly from that batch at once. Exactly one may win; LOAD-LATE untouched.
  {
    const rs = await Promise.all(terms.map((t) => {
      const items = [{ product_id: probeProductId, pack_size: 10, quantity: 10, price: 15, sub_total: 150, batch_number: 'LOAD-EARLY', expiry: '2027-01-01' }];
      return api(t.token, 'probe_last_pack', t.idx, 'POST', '/api/sale-invoices', salePayload(items, false));
    }));
    const wins = rs.filter((r) => r.status === 201);
    if (wins.length) { tracked.saleCount += wins.length; tracked.saleTotal = r2(tracked.saleTotal + 150 * wins.length);
      tracked.cashSaleReceived = r2(tracked.cashSaleReceived + 150 * wins.length); tracked.cashDelta = r2(tracked.cashDelta + 150 * wins.length);
      for (const w of wins) { const inv = w.json?.invoice || w.json; if (inv?.posted_number) tracked.postedNumbers.push(inv.posted_number); } }
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    const batches = db.prepare('SELECT batch_number, quantity FROM batches WHERE product_id = ? ORDER BY expiry_date').all(probeProductId);
    const prod = db.prepare('SELECT quantity FROM products WHERE id = ?').get(probeProductId);
    db.close();
    probeResults.lastPack = { statuses: rs.map((r) => r.status), winners: wins.length,
      loserBodies: rs.filter((r) => r.status !== 201).map((r) => r.text.slice(0, 160)),
      batchesAfter: batches, productQtyAfter: prod.quantity };
  }
  // (b) concurrent customer payments, same customer, distinct amounts.
  {
    const amounts = terms.map((_, i) => 100 + i * 7);
    const before = tracked.customerPayments;
    const rs = await Promise.all(terms.map((t, i) => api(t.token, 'probe_cust_payment', t.idx, 'POST', '/api/payments',
      { party_type: 'customer', party_id: customerId, amount: amounts[i], payment_date: DATE, payment_method: 'cash', idempotency_key: uniq() })));
    rs.forEach((r, i) => { if (r.status === 201) { tracked.customerPayments = r2(tracked.customerPayments + amounts[i]); tracked.customerPaymentCount++; tracked.cashDelta = r2(tracked.cashDelta + amounts[i]); } });
    probeResults.concurrentPayments = { statuses: rs.map((r) => r.status), amounts,
      trackedDelta: r2(tracked.customerPayments - before), expectedDelta: r2(amounts.reduce((a, b) => a + b, 0)) };
  }
  // (c) concurrent sale returns of the SAME invoice line: sell 10u, all return 10u.
  {
    const items = [{ product_id: MIX_PRODUCTS[0], pack_size: 10, quantity: 10, price: 15, sub_total: 150 }];
    const sale = await api(terms[0].token, 'probe_return_sale', 0, 'POST', '/api/sale-invoices', salePayload(items, false));
    const inv = sale.json?.invoice || sale.json;
    if (sale.status === 201) { tracked.saleCount++; tracked.saleTotal = r2(tracked.saleTotal + 150);
      tracked.cashSaleReceived = r2(tracked.cashSaleReceived + 150); tracked.cashDelta = r2(tracked.cashDelta + 150);
      tracked.productDelta[MIX_PRODUCTS[0]] -= 10; if (inv?.posted_number) tracked.postedNumbers.push(inv.posted_number); }
    const rs = await Promise.all(terms.map((t) => api(t.token, 'probe_sale_return', t.idx, 'POST', '/api/sale-returns', {
      customer_id: customerId, sale_invoice_id: inv?.id, date: DATE, settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: MIX_PRODUCTS[0], unit_return_quantity: 10, unit_sale_price: 15 }],
    })));
    const wins = rs.filter((r) => r.status === 201).length;
    if (wins) { tracked.returnTotal = r2(tracked.returnTotal + 150 * wins); tracked.returnCount += wins;
      tracked.cashDelta = r2(tracked.cashDelta - 150 * wins); tracked.productDelta[MIX_PRODUCTS[0]] += 10 * wins; }
    probeResults.concurrentReturns = { saleStatus: sale.status, invoiceId: inv?.id,
      statuses: rs.map((r) => r.status), winners: wins,
      loserBodies: rs.filter((r) => r.status !== 201).map((r) => r.text.slice(0, 160)) };
  }
  // (d) simultaneous drawer withdrawals + cash sales, session open.
  {
    const ops = [];
    terms.forEach((t, i) => {
      ops.push(api(t.token, 'probe_drawer_out', t.idx, 'POST', '/api/cash-drawer/transaction',
        { type: 'cash_out', amount: 20 + i, notes: `TEST ${RUN_TAG} probe payout` })
        .then((r) => { if (r.status === 200 || r.status === 201) { tracked.drawerOps++; tracked.drawerOut = r2(tracked.drawerOut + 20 + i); tracked.cashDelta = r2(tracked.cashDelta - (20 + i)); } return r; }));
      ops.push(doSale(t, false));
    });
    const rs = await Promise.all(ops);
    probeResults.drawerVsSales = { statuses: rs.map((r) => r.status) };
  }
}

// ---------- stats ----------
function pct(sorted, p) { if (!sorted.length) return null; const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1); return r2(sorted[Math.max(0, i)]); }
function statsFor(rows) {
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
  return { n: ms.length, p50: pct(ms, 50), p95: pct(ms, 95), p99: pct(ms, 99), max: ms.length ? r2(ms[ms.length - 1]) : null,
    mean: ms.length ? r2(ms.reduce((a, b) => a + b, 0) / ms.length) : null,
    over5s: ms.filter((x) => x > 5000).length };
}

// ---------- main ----------
const startedAt = new Date().toISOString();
let integrity = {};
let exitCode = 0;
try {
  await waitBoot();
  const tokens = [];
  for (const u of terminalUsers) tokens.push(await login(u.email));
  const terms = terminalUsers.slice(0, TERMINALS).map((u, i) => ({ idx: i, token: tokens[i], recentSales: [] }));
  const bgToken = tokens[TERMINALS];

  // Open the one shop-wide drawer session at the book figure.
  const open = await api(terms[0].token, 'drawer_open', 0, 'POST', '/api/cash-drawer/open', { opening_balance: baseline.cashBalance });
  if (![200, 201].includes(open.status)) throw new Error(`drawer open ${open.status} ${open.text.slice(0, 300)}`);
  const sessionId = open.json?.session?.id || open.json?.id || null;
  console.log(`[load] drawer session ${sessionId} opening=${baseline.cashBalance}`);

  // Report endpoint timing sanity (single shot, idle) for the record.
  let reportIdleMs = null;
  if (REPORT_PATH) {
    const t0 = performance.now();
    const rr = await fetch(BASE + REPORT_PATH, { headers: { Authorization: `Bearer ${bgToken}` } });
    await rr.text(); reportIdleMs = r2(performance.now() - t0);
    console.log(`[load] report idle ${REPORT_PATH} -> ${rr.status} ${reportIdleMs}ms`);
  }

  const bg = [healthLoop(), resourceLoop(), whatsappStubLoop()];
  if (REPORT_PATH) bg.push(reportLoop(bgToken));

  if (args.probes) { await probes(terms); console.log('[load] probes done', JSON.stringify(probeResults).slice(0, 600)); }

  const mixStart = Date.now();
  if (DURATION_S > 0) {
    const deadline = mixStart + DURATION_S * 1000;
    const worker = async (term) => {
      while (Date.now() < deadline && !serverExited) {
        const roll = rnd();
        if (roll < 0.40) await doSale(term, rnd() < 0.35);
        else if (roll < 0.55) await doCustomerPayment(term);
        else if (roll < 0.68) await doPurchase(term);
        else if (roll < 0.78) await doSaleReturn(term);
        else if (roll < 0.90) await doDrawer(term);
        else await doSearch(term);
        await sleep(THINK_MIN + rnd() * (THINK_MAX - THINK_MIN));
      }
    };
    await Promise.all(terms.map(worker));
  }
  const mixSeconds = r2((Date.now() - mixStart) / 1000);
  stopFlag = true;
  await Promise.race([Promise.all(bg), sleep(5000)]);

  // ---------- integrity ----------
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const d1 = (sql, ...p) => db.prepare(sql).get(...p);
  const cashNow = Number(d1('SELECT current_balance b FROM accounts WHERE id = ?', baseline.cashAccountId).b);
  const accountTxnNow = Number(d1('SELECT COUNT(*) c FROM account_transactions WHERE account_id = ?', baseline.cashAccountId).c);
  const drawerTxns = sessionId ? Number(d1('SELECT COUNT(*) c FROM cash_drawer_transactions WHERE session_id = ?', sessionId).c) : null;
  const newSales = db.prepare('SELECT id, posted_number, total, total_receive, invoice_type FROM sale_invoices WHERE id > ? AND customer_id = ? ORDER BY id').all(baseline.maxSaleId, customerId);
  const nums = newSales.map((s) => s.posted_number);
  const suffixes = nums.map((n) => Number(String(n).replace(/\D/g, ''))).filter(Number.isFinite).sort((a, b) => a - b);
  const gaps = suffixes.length ? (suffixes[suffixes.length - 1] - suffixes[0] + 1) - suffixes.length : 0;
  const stockCheck = MIX_PRODUCTS.map((id) => {
    const qty = Number(d1('SELECT quantity q FROM products WHERE id = ?', id).q);
    const expected = baseline.productQty[id] + tracked.productDelta[id];
    return { productId: id, qty, expected, ok: qty === expected };
  });
  const negBatches = Number(d1('SELECT COUNT(*) c FROM batches WHERE quantity < 0').c);
  const negProducts = Number(d1("SELECT COUNT(*) c FROM products WHERE quantity < 0 AND product_code LIKE ?", `${RUN_TAG}%`).c);
  const custPaySum = Number(d1("SELECT COALESCE(SUM(amount),0) s FROM payments WHERE party_type='customer' AND party_id = ? AND (status IS NULL OR status != 'reversed')", customerId).s);
  const suppInv = d1('SELECT COUNT(*) c, COALESCE(SUM(total_amount),0) s, COALESCE(SUM(total_paid),0) p FROM purchase_invoices WHERE supplier_id = ?', supplierId);
  const retSum = Number(d1('SELECT COALESCE(SUM(total),0) s FROM sale_returns WHERE customer_id = ?', customerId).s);
  const waNow = Number(d1('SELECT COUNT(*) c FROM whatsapp_messages').c);
  const probeBatches = db.prepare('SELECT batch_number, quantity FROM batches WHERE product_id = ? ORDER BY expiry_date').all(probeProductId);
  db.close();

  const drawerCur = await api(terms[0].token, 'drawer_current', 0, 'GET', '/api/cash-drawer/current');
  const drawerExpected = drawerCur.json?.summary?.expected_balance ?? null;
  const creditSummary = await api(terms[0].token, 'credit_summary', 0, 'GET', `/api/customers/${customerId}/credit-summary`);

  integrity = {
    cashBalanceBefore: baseline.cashBalance, cashBalanceAfter: cashNow,
    cashDeltaActual: r2(cashNow - baseline.cashBalance), cashDeltaTracked: tracked.cashDelta,
    cashExact: Math.abs(r2(cashNow - baseline.cashBalance) - tracked.cashDelta) < 0.005,
    drawerSessionId: sessionId, drawerTxnCount: drawerTxns,
    cashAccountTxnDelta: accountTxnNow - baseline.accountTxnCount,
    mirrorCountEqual: drawerTxns === (accountTxnNow - baseline.accountTxnCount),
    drawerExpected: drawerExpected === null ? null : Number(drawerExpected),
    drawerEqualsCashInHand: drawerExpected !== null && Math.abs(Number(drawerExpected) - cashNow) < 0.005,
    salesInDb: newSales.length, salesTracked: tracked.saleCount,
    saleTotalDb: r2(newSales.reduce((s, x) => s + Number(x.total), 0)), saleTotalTracked: tracked.saleTotal,
    postedNumbersUnique: new Set(nums).size === nums.length, postedNumberGaps: gaps,
    stockExact: stockCheck.every((s) => s.ok), stockMismatches: stockCheck.filter((s) => !s.ok),
    negativeBatches: negBatches, negativeTestProducts: negProducts,
    customerPaymentsDb: r2(custPaySum), customerPaymentsTracked: tracked.customerPayments,
    supplierInvoicesDb: { count: Number(suppInv.c), total: r2(Number(suppInv.s)), paid: r2(Number(suppInv.p)) },
    supplierTracked: { count: tracked.purchaseCount, total: tracked.purchaseTotal },
    returnsDbTotal: r2(retSum), returnsTrackedTotal: tracked.returnTotal,
    whatsappStubTracked: tracked.whatsappStub, whatsappRowsDelta: waNow - baseline.whatsappCount,
    probeBatchesAfter: probeBatches,
    customerNetBalanceApi: creditSummary.json?.net_balance ?? null,
  };
  integrity.correctnessOk = integrity.cashExact && integrity.mirrorCountEqual && integrity.drawerEqualsCashInHand
    && integrity.salesInDb === integrity.salesTracked && integrity.postedNumbersUnique && integrity.postedNumberGaps === 0
    && integrity.stockExact && negBatches === 0 && negProducts === 0
    && Math.abs(integrity.customerPaymentsDb - integrity.customerPaymentsTracked) < 0.005
    && Math.abs(integrity.returnsDbTotal - integrity.returnsTrackedTotal) < 0.005
    && integrity.supplierInvoicesDb.count === integrity.supplierTracked.count;

  // ---------- summarise ----------
  const byOp = {};
  for (const op of [...new Set(metrics.map((m) => m.op))]) byOp[op] = statsFor(metrics.filter((m) => m.op === op));
  const saleRows = metrics.filter((m) => m.op === 'sale_cash' || m.op === 'sale_credit');
  const statusCounts = {};
  for (const m of metrics) statusCounts[m.status] = (statusCounts[m.status] || 0) + 1;
  const busyErrors = errors.filter((e) => /locked|busy|SQLITE_BUSY/i.test(e.body));
  const inReport = (t0) => reportWindows.some((w) => t0 >= w.t0 && t0 <= w.t1);
  const healthIn = healthSamples.filter((h) => inReport(h.t0));
  const healthOut = healthSamples.filter((h) => !inReport(h.t0));
  const cpu = resourceSamples.map((s) => s.cpuPct).filter((x) => x !== null);
  const result = {
    runTag: RUN_TAG, startedAt, terminals: TERMINALS, durationRequestedS: DURATION_S, mixSeconds,
    probesRun: !!args.probes, reportPath: REPORT_PATH, reportIdleMs, thinkMs: [THINK_MIN, THINK_MAX],
    seedDb: SEED_DB, workdir, serverPid: server.pid, serverExited,
    totalRequests: metrics.length, statusCounts, byOp,
    saleCreate: statsFor(saleRows), overall: statsFor(metrics.filter((m) => m.terminal >= 0)),
    report: statsFor(metrics.filter((m) => m.op === 'report')),
    health: { all: statsFor(healthSamples), duringReport: statsFor(healthIn), outsideReport: statsFor(healthOut),
      reportInFlightShare: healthSamples.length ? r2(healthIn.length / healthSamples.length) : null },
    resources: { cpuPctMean: cpu.length ? r2(cpu.reduce((a, b) => a + b, 0) / cpu.length) : null,
      cpuPctMax: cpu.length ? Math.max(...cpu) : null,
      rssMbMax: resourceSamples.length ? Math.max(...resourceSamples.map((s) => s.rssMb)) : null,
      walBytesMax: resourceSamples.length ? Math.max(...resourceSamples.map((s) => s.walBytes)) : null,
      walBytesEnd: resourceSamples.length ? resourceSamples[resourceSamples.length - 1].walBytes : null,
      samples: resourceSamples.length },
    busyLockedErrors: busyErrors.length, busySamples: busyErrors.slice(0, 5),
    errorSamples: errors.slice(0, 20), errorCount: errors.length,
    tracked, probes: probeResults, integrity,
  };
  console.log(JSON.stringify(result, null, 2));
  if (args.out) { const out = path.resolve(args.out.replace(/^~/, os.homedir())); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(result, null, 2)); console.log(`[load] wrote ${out}`); }
  const fivexx = metrics.filter((m) => m.status >= 500 || m.status === 0).length;
  if (!integrity.correctnessOk || fivexx > 0) exitCode = 1;
  console.log(`[load] correctnessOk=${integrity.correctnessOk} 5xx/network=${fivexx} sale p95=${result.saleCreate.p95} p99=${result.saleCreate.p99} max=${result.overall.max}`);
} catch (e) {
  console.error('[load] FATAL', e);
  exitCode = 2;
} finally {
  stopFlag = true;
  try { server.kill('SIGTERM'); } catch { /* gone */ }
  await sleep(1500);
  try { server.kill('SIGKILL'); } catch { /* gone */ }
  serverLog.end();
  if (!args.keep) { try { fs.rmSync(workdir, { recursive: true, force: true }); } catch { /* ignore */ } }
  else console.log(`[load] kept scratch at ${workdir}`);
}
process.exit(exitCode);

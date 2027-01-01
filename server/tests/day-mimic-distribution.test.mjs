// Day-mimic distribution blockers (2027-01-01): a realistic distribution
// day hit five blockers —
//  1. Claims / Principal Excel company dropdown empty although products
//     carry companies (brands): principal master must sync from product
//     brands, without resurrecting a deliberately deleted/unlinked one.
//  2. Scheme slab 10+1 at qty 100 gave bonus 1, not 10 (single open-ended
//     slab repeats like a ratio; bounded tier brackets stay single-award),
//     and distribution rest-bonus carries the remainder (105 -> 10 free,
//     rest 5; next 5 completes the set).
//  3. Scheme product picker truncated at ~100 with no search: the picker
//     must reuse the shared product search modal (server search), so a
//     product beyond the first 100 is findable.
//  4. Customer edit dropdown auto-submitted and left the page (Enter on a
//     closed react-select / plain field = implicit form submission).
//  5. Wholesale qty 100 against batch available 64 gave no warning: the
//     row must warn inline and submit must name the batch; the server
//     already rejects and must keep rejecting with batch figures.
// Fake seeded data only, scratch SQLite.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3999;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `daymimic-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_BACKUP_DIR = path.join(scratchDir, 'backups');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const day = (offset) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return d.toISOString().slice(0, 10);
};
const TODAY = day(0);
const readSrc = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

let server; let agent; let adminToken;
let brandAlpha; let brandBeta; let brandGamma;
let productAlpha; let productBeta; let productGamma; let productBatch;
let customerId;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
function dbNum(sql) { return Number(dbq(sql) || 0); }
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* binary */ }
  return { status: resp.status, json, text };
}
async function sale(items, extra = {}) {
  const total = items.reduce((s, i) => s + i.quantity * i.price, 0);
  return api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'credit', sale_type: 'wholesale', wholesale_type: 'unit',
      customer_id: customerId, date: TODAY, payment_method: 'cash',
      gross_amount: total, total, total_receive: 0,
      items: items.map((i) => ({
        pack_size: 10, item_discount_percentage: 0,
        sub_total: i.quantity * i.price, ...i,
      })),
      ...extra,
    },
  });
}
const bonusOf = (invId) => dbNum(
  `SELECT COALESCE(SUM(bonus),0) FROM sale_invoice_items WHERE sale_invoice_id=${invId};`);
const restOf = (pid) => dbNum(
  `SELECT COALESCE(SUM(progress_qty),0) FROM distribution_rest_bonus_balances
    WHERE customer_id=${customerId} AND product_id=${pid};`);

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok,
    'server boot');
  const login = await api(null, '/api/login',
    { method: 'POST', body: { email: 'admin@example.com', password: 'password' } });
  assert.equal(login.status, 200, login.text);
  adminToken = login.json.token;

  dbq(`UPDATE settings SET business_mode='both', sale_system='retail_wholesale',
       distribution_grandfathered=1 WHERE id=1;`);
  dbq(`INSERT INTO categories (name) VALUES ('DAYMIMIC CAT');
       INSERT INTO brands (name) VALUES
         ('DAYMIMIC ALPHA'), ('DAYMIMIC BETA'), ('DAYMIMIC GAMMA'),
         ('DAYMIMIC EMPTY BRAND');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='DAYMIMIC CAT';"));
  brandAlpha = Number(dbq("SELECT id FROM brands WHERE name='DAYMIMIC ALPHA';"));
  brandBeta = Number(dbq("SELECT id FROM brands WHERE name='DAYMIMIC BETA';"));
  brandGamma = Number(dbq("SELECT id FROM brands WHERE name='DAYMIMIC GAMMA';"));
  const mkProduct = (code, name, qty, brandId) => {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity,
           pack_purchase_price, pack_sale_price, unit_purchase_price,
           unit_sale_price, whole_sale_pack_price, whole_sale_unit_price,
           category_id, brand_id, barcode)
         VALUES ('${code}','${name}',10,${qty},500,1000,50,100,800,80,
                 ${catId},${brandId},'${code}-BC');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  productAlpha = mkProduct('DAY-A', 'DAYMIMIC ALPHA PRODUCT', 100000, brandAlpha);
  productBeta = mkProduct('DAY-B', 'DAYMIMIC BETA PRODUCT', 100000, brandBeta);
  productGamma = mkProduct('DAY-G', 'DAYMIMIC GAMMA PRODUCT', 100000, brandGamma);
  // Batch-warning product: 200 on hand, but the picked batch holds 64.
  productBatch = mkProduct('DAY-BATCH', 'DAYMIMIC BATCH PRODUCT', 200, brandAlpha);
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, unit_purchase_price)
       VALUES (${productAlpha},'DAY-BA1','${day(365)}',100000,50),
              (${productBeta},'DAY-BB1','${day(365)}',100000,20),
              (${productGamma},'DAY-BG1','${day(365)}',100000,50),
              (${productBatch},'DAY-B64','${day(365)}',64,50),
              (${productBatch},'DAY-B136','${day(400)}',136,50);`);
  // 150 fillers push the ZZZ target beyond any first-100 picker page.
  const fillers = [];
  for (let n = 1; n <= 150; n++) {
    const tag = String(n).padStart(3, '0');
    fillers.push(`('DAY-F${tag}','DAYMIMIC FILLER ${tag}',10,1000,500,1000,50,100,800,80,${catId},${brandAlpha},'DAY-F${tag}-BC')`);
  }
  fillers.push(`('DAY-ZZZ','DAYMIMIC ZZZ TARGET',10,1000,500,1000,50,100,800,80,${catId},${brandAlpha},'DAY-ZZZ-BC')`);
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity,
         pack_purchase_price, pack_sale_price, unit_purchase_price,
         unit_sale_price, whole_sale_pack_price, whole_sale_unit_price,
         category_id, brand_id, barcode) VALUES ${fillers.join(',')};`);

  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  const open = await api(adminToken, '/api/cash-drawer/open',
    { method: 'POST', body: { opening_balance: 1000000 } });
  assert.equal(open.status, 201, open.text);

  const cust = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: {
      name: 'DAYMIMIC Pharmacy', phone: '03003330001',
      distribution_customer_type: 'Retail Pharmacy',
      credit_limit: 5000000, credit_days: 30,
      drug_licence_no: 'DAY-LIC-001', tax_number: 'DAY-NTN-001',
    },
  });
  assert.equal(cust.status, 201, cust.text);
  customerId = cust.json.id;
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

// ---- 1. Principal master sync from product brands ----------------------
test('companies dropdown syncs principals from product brands (Claims/Excel source)', async () => {
  assert.equal(dbNum('SELECT COUNT(*) FROM distribution_companies;'), 0,
    'precondition: principal master starts empty');
  // Claims (Module2), Principal Excel (Module4) and Schemes (Module3)
  // all read this one endpoint for their company dropdown.
  let r = await api(adminToken, '/api/distribution/companies');
  assert.equal(r.status, 200, r.text);
  const names = r.json.map((c) => c.name);
  assert.ok(names.includes('DAYMIMIC ALPHA'), `alpha synced: ${names}`);
  assert.ok(names.includes('DAYMIMIC BETA'), `beta synced: ${names}`);
  assert.ok(names.includes('DAYMIMIC GAMMA'), `gamma synced: ${names}`);
  assert.ok(!names.includes('DAYMIMIC EMPTY BRAND'),
    'brand with no products is not a principal');
  const alpha = r.json.find((c) => c.name === 'DAYMIMIC ALPHA');
  assert.deepEqual(alpha.brand_ids, [brandAlpha], 'brand linked to its principal');
  assert.ok(alpha.products_count >= 150, `products counted: ${alpha.products_count}`);

  // Idempotent: a second read creates no duplicates.
  r = await api(adminToken, '/api/distribution/companies');
  assert.equal(r.json.filter((c) => c.name === 'DAYMIMIC ALPHA').length, 1);
  assert.equal(dbNum('SELECT COUNT(*) FROM distribution_companies;'), 3);

  // A manually named principal (different case) is linked, not duplicated:
  // rename beta principal away, unlink its brand, then a manual company
  // with the brand name must adopt the brand on next sync.
  const beta = r.json.find((c) => c.name === 'DAYMIMIC BETA');
  let u = await api(adminToken, `/api/distribution/companies/${beta.id}`, {
    method: 'PUT', body: { name: 'Beta Holdings', brand_ids: [] },
  });
  assert.equal(u.status, 200, u.text);
  // Deliberate unlink is respected: sync must not recreate DAYMIMIC BETA.
  r = await api(adminToken, '/api/distribution/companies');
  assert.ok(!r.json.some((c) => c.name === 'DAYMIMIC BETA'),
    'unlinked brand stays unlinked');
  // Manual create with the brand name + link clears the exclusion.
  u = await api(adminToken, '/api/distribution/companies', {
    method: 'POST', body: { name: 'DAYMIMIC BETA', brand_ids: [brandBeta] },
  });
  assert.equal(u.status, 201, u.text);
  r = await api(adminToken, '/api/distribution/companies');
  assert.equal(r.json.filter((c) => c.name === 'DAYMIMIC BETA').length, 1);

  // Deliberate delete is respected too (no resurrection on next read).
  const gamma = r.json.find((c) => c.name === 'DAYMIMIC GAMMA');
  const del = await api(adminToken, `/api/distribution/companies/${gamma.id}`,
    { method: 'DELETE' });
  assert.equal(del.status, 204, del.text);
  r = await api(adminToken, '/api/distribution/companies');
  assert.ok(!r.json.some((c) => c.name === 'DAYMIMIC GAMMA'),
    'deleted principal does not come back by itself');
  // ...until a person adds it again.
  u = await api(adminToken, '/api/distribution/companies', {
    method: 'POST', body: { name: 'DAYMIMIC GAMMA', brand_ids: [brandGamma] },
  });
  assert.equal(u.status, 201, u.text);
  r = await api(adminToken, '/api/distribution/companies');
  assert.ok(r.json.some((c) => c.name === 'DAYMIMIC GAMMA'));
});

// ---- 2. Scheme slab 10+1 at qty 100 + rest bonus -----------------------
test('trade scheme single open slab 10+1: qty 100 earns bonus 10, not 1', async () => {
  const mk = await api(adminToken, '/api/trade-schemes', {
    method: 'POST',
    body: {
      name: 'DAYMIMIC 10+1 slab', scheme_type: 'slab', target_type: 'product',
      target_id: productAlpha, bonus_type: 'unit', sale_type: 'wholesale',
      is_active: true,
      slabs: [{ min_qty: 10, max_qty: null, bonus_qty: 1 }],
    },
  });
  assert.equal(mk.status, 201, mk.text);

  // Frontend evaluator (wholesale form live bonus) agrees with server.
  const { evaluateTradeScheme } = await import('../../resources/js/Formula/TradeScheme.js');
  const fe = evaluateTradeScheme(
    { product_id: productAlpha, quantity: 100, pack_size: 10 },
    [{
      id: 1, name: 'DAYMIMIC 10+1 slab', scheme_type: 'slab',
      target_type: 'product', target_id: productAlpha, bonus_type: 'unit',
      slabs: [{ min_qty: 10, max_qty: null, bonus_qty: 1 }],
    }],
    { brand_id: brandAlpha, pack_size: 10 },
    { sale_type: 'wholesale' });
  assert.equal(fe.bonus, '10', `frontend bonus at qty 100: ${JSON.stringify(fe)}`);
  const fe105 = evaluateTradeScheme(
    { product_id: productAlpha, quantity: 105, pack_size: 10 },
    [{
      id: 1, name: 'DAYMIMIC 10+1 slab', scheme_type: 'slab',
      target_type: 'product', target_id: productAlpha, bonus_type: 'unit',
      slabs: [{ min_qty: 10, max_qty: null, bonus_qty: 1 }],
    }],
    { brand_id: brandAlpha, pack_size: 10 },
    { sale_type: 'wholesale' });
  assert.equal(fe105.bonus, '10', 'qty 105 still earns 10 (5 remainder, no extra)');

  // Bounded tier brackets keep single-award semantics.
  const tiered = evaluateTradeScheme(
    { product_id: productBeta, quantity: 100, pack_size: 10 },
    [{
      id: 2, name: 'tiered', scheme_type: 'slab', target_type: 'product',
      target_id: productBeta, bonus_type: 'unit',
      slabs: [
        { min_qty: 10, max_qty: 24, bonus_qty: 1 },
        { min_qty: 25, max_qty: 49, bonus_qty: 3 },
        { min_qty: 50, max_qty: null, bonus_qty: 5 },
      ],
    }],
    { brand_id: brandBeta, pack_size: 10 },
    { sale_type: 'wholesale' });
  assert.equal(tiered.bonus, '5', 'multi-tier bracket awards once, not per multiple');

  // Server-authoritative bonus on the saved wholesale invoice.
  const inv = await sale([{
    product_id: productAlpha, quantity: 100, price: 80, batch_number: 'DAY-BA1',
  }]);
  assert.equal(inv.status, 201, inv.text);
  assert.equal(bonusOf(inv.json.id), 10, 'saved invoice bonus units');
});

test('distribution scheme 10+1 rest bonus: 105 -> 10 free rest 5, next 5 completes', async () => {
  const companies = await api(adminToken, '/api/distribution/companies');
  const gamma = companies.json.find((c) => c.name === 'DAYMIMIC GAMMA');
  assert.ok(gamma, 'gamma principal available for scheme claim company');
  const scheme = await api(adminToken, '/api/distribution/schemes', {
    method: 'POST',
    body: {
      name: 'DAYMIMIC Buy 10 Get 1', kind: 'bonus', applies_scope: 'product',
      applies_id: productGamma, company_id: gamma.id,
      buy_qty: 10, get_qty: 1, valid_from: day(-1), valid_to: day(30),
    },
  });
  assert.equal(scheme.status, 201, scheme.text);

  const inv1 = await sale([{
    product_id: productGamma, quantity: 105, price: 80, batch_number: 'DAY-BG1',
  }]);
  assert.equal(inv1.status, 201, inv1.text);
  assert.equal(bonusOf(inv1.json.id), 10, 'qty 105 earns 10 free');
  assert.equal(restOf(productGamma), 5, 'remainder 5 carried as rest-bonus');
  assert.match(inv1.json.scheme_tags[0].label, /10 free, rest 5\/10/);

  const inv2 = await sale([{
    product_id: productGamma, quantity: 5, price: 80, batch_number: 'DAY-BG1',
  }]);
  assert.equal(inv2.status, 201, inv2.text);
  assert.equal(bonusOf(inv2.json.id), 1, 'rest 5 + qty 5 completes one set');
  assert.equal(restOf(productGamma), 0, 'rest cleared after completion');
});

// ---- 3. Scheme product picker beyond first 100 -------------------------
test('scheme product picker searches server-side beyond the first 100', async () => {
  // The old picker source is capped at 100 and misses the target.
  const page = await api(adminToken, '/api/products?per_page=1000');
  assert.equal(page.status, 200, page.text);
  assert.equal(page.json.data.length, 100, 'products index caps per_page at 100');
  // Index is newest-first, so the oldest product falls off the page.
  assert.ok(!page.json.data.some((p) => p.name === 'DAYMIMIC ALPHA PRODUCT'),
    'older product beyond first 100 (the truncation blocker)');
  // The shared product search modal queries this endpoint by typed text.
  const found = await api(adminToken,
    '/api/products/search?q=DAYMIMIC%20ALPHA%20PRODUCT&limit=50');
  assert.equal(found.status, 200, found.text);
  const list = Array.isArray(found.json) ? found.json : found.json.data;
  assert.ok(list.some((p) => p.name === 'DAYMIMIC ALPHA PRODUCT'),
    'search finds the product beyond the first 100');

  // Scheme form reuses the shared modal picker for product scope instead
  // of a plain <select> over the truncated lookup list; the modal
  // component itself is unchanged (function never changes).
  const module3 = readSrc('resources/js/pages/Distribution/Module3.jsx');
  assert.match(module3, /ProductSearchInput/,
    'scheme form uses the shared product search picker');
  assert.doesNotMatch(module3, /product:\s*lookups\.products/,
    'scheme product options no longer come from the truncated list');
});

// ---- 4. Customer edit dropdown must not auto-submit --------------------
test('customer form: Enter on a dropdown/field does not submit or leave', () => {
  const form = readSrc('resources/js/pages/Customers/CustomerForm.jsx');
  // Form-level Enter guard: implicit submission is prevented for
  // react-select dropdowns and plain fields; only the submit button /
  // Alt+S saves (Edit page navigates away only after a real save).
  assert.match(form, /onKeyDown=\{handleFormEnterKey\}/,
    'customer form guards Enter at form level');
  assert.match(form, /react-select__control|role.*combobox|combobox/,
    'guard recognises react-select dropdowns');
  assert.match(form, /e\.preventDefault\(\)/,
    'guard prevents implicit submission');
});

// ---- 5. Wholesale qty 100 vs batch available 64 ------------------------
test('wholesale qty 100 vs batch 64: inline warning + server batch refusal', async () => {
  const wholesale = readSrc('resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx');
  assert.match(wholesale, /data-testid="wholesale-batch-stock-warning"/,
    'row shows a visible batch stock warning, not only a red border');
  assert.match(wholesale, /in this batch/,
    'warning names the batch availability in plain words');
  assert.match(wholesale, /exceeds batch/,
    'submit check names the batch before saving');

  // Server truth unchanged: total stock (200) covers 100, the picked
  // batch (64) does not, so the save is refused with batch figures.
  const inv = await sale([{
    product_id: productBatch, quantity: 100, price: 80, batch_number: 'DAY-B64',
  }]);
  assert.equal(inv.status, 422, inv.text);
  assert.match(inv.text, /DAY-B64/);
  assert.match(inv.text, /Available: 64/);
  assert.match(inv.text, /requested: 100/);
  assert.equal(dbNum("SELECT quantity FROM batches WHERE batch_number='DAY-B64';"), 64,
    'refused sale deducts nothing');
});

// Clinical checks STRESS (gap #6, 2026-12-14): modes across every sale
// path incl. held-draft convert, each seeded interaction category,
// duplicate class, breastfeeding, age max, edited rules taking effect,
// walk-in, food allergy no-block, clean large cart no false block,
// performance with large cart + many allergies, override refusals.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3453;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `clinical-stress-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent;
let adminToken; let cashierToken;
let allergyCustId; let breastId; let elderlyId; let cleanCustId;
const P = {}; // product code -> id
let catId; let brandId; let supplierId;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers, body: payload });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
function saleBody(codes, extra = {}) {
  const ids = (Array.isArray(codes) ? codes : [codes]).map((c) => P[c]);
  const total = ids.length * 100;
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: cleanCustId, date: '2026-12-14', payment_method: 'cash',
    gross_amount: total, total, total_receive: total,
    items: ids.map((id) => ({ product_id: id, pack_size: 10, quantity: 10, price: 10, sub_total: 100 })),
    ...extra,
  };
}
async function setMode(mode) {
  const r = await api(adminToken, '/api/settings', { method: 'POST', body: { clinical_check_mode: mode } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.clinical_check_mode, mode);
}
const findingsOf = (r) => r.json.clinical_findings || r.json.clinical_warning?.findings || [];

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST STRESS CAT');
       INSERT INTO brands (name) VALUES ('TEST STRESS BRAND');
       INSERT INTO suppliers (name) VALUES ('TEST STRESS SUPPLIER');`);
  catId = Number(dbq("SELECT id FROM categories WHERE name='TEST STRESS CAT';"));
  brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST STRESS BRAND';"));
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST STRESS SUPPLIER';"));
  let bc = 883000;
  const prod = (code, name, formulation, extraCols = '', extraVals = '') => {
    bc += 1;
    dbq(`INSERT INTO products (product_code, name, formulation, pack_size, quantity, pack_purchase_price, pack_sale_price,
       unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price,
       category_id, brand_id, supplier_id, barcode, narcotic, drug_schedule ${extraCols})
     VALUES ('${code}','${name}','${formulation}',10,100000,50,100,5,10,90,9,${catId},${brandId},${supplierId},'${bc}','no','otc' ${extraVals});`);
    P[code] = Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  prod('S-AMOX', 'AMOXIL 250MG', 'Amoxicillin Trihydrate 250mg', ', drug_class', ", 'penicillin'");
  prod('S-CEF', 'CEFALEXIN 500MG', 'Cefalexin 500mg');
  prod('S-MERO', 'MERONEM 1G', 'Meropenem 1g');
  prod('S-WARF', 'WARFARIN 5MG', 'Warfarin Sodium 5mg');
  prod('S-ASP', 'ASPIRIN 75MG', 'Aspirin 75mg');
  prod('S-BRU', 'BRUFEN 400MG', 'Ibuprofen 400mg');
  prod('S-DICLO', 'DICLOFENAC 50MG', 'Diclofenac Sodium 50mg');
  prod('S-CLARI', 'KLARICID 500MG', 'Clarithromycin 500mg');
  prod('S-SIMVA', 'SIMVASTATIN 20MG', 'Simvastatin 20mg');
  prod('S-SERT', 'SERTRALINE 50MG', 'Sertraline 50mg');
  prod('S-PHEN', 'PHENELZINE 15MG', 'Phenelzine 15mg');
  prod('S-SILD', 'SILDENAFIL 50MG', 'Sildenafil 50mg');
  prod('S-GTN', 'ANGISED 0.5MG', 'Glyceryl Trinitrate 0.5mg');
  prod('S-ALP', 'ALPRAZOLAM 0.5MG', 'Alprazolam 0.5mg');
  prod('S-MORPH', 'MORPHINE 10MG', 'Morphine Sulfate 10mg');
  prod('S-ENA', 'ENALAPRIL 10MG', 'Enalapril Maleate 10mg');
  prod('S-LOS', 'LOSARTAN 50MG', 'Losartan Potassium 50mg');
  prod('S-MTX', 'METHOTREXATE 2.5MG', 'Methotrexate 2.5mg');
  prod('S-TMP', 'TRIMETHOPRIM 200MG', 'Trimethoprim 200mg');
  prod('S-CLOPI', 'CLOPIDOGREL 75MG', 'Clopidogrel 75mg');
  prod('S-OME', 'OMEPRAZOLE 20MG', 'Omeprazole 20mg');
  prod('S-LITH', 'LITHIUM 300MG', 'Lithium Carbonate 300mg');
  prod('S-PAN', 'PANADOL 500MG', 'Paracetamol 500mg');
  prod('S-CET', 'CETIRIZINE 10MG', 'Cetirizine 10mg');
  prod('S-LOR', 'LORATADINE 10MG', 'Loratadine 10mg');
  prod('S-ISO', 'ISOTRETINOIN 10MG', 'Isotretinoin 10mg', ', pregnancy_warning', ", 'contraindicated'");
  prod('S-VALP', 'EPILIM 200MG', 'Sodium Valproate 200mg');
  prod('S-GERI', 'GERIATRIC TONIC', 'Multivitamin', ', max_age_years', ', 65');
  prod('S-KID', 'KIDS SYRUP', 'Dextromethorphan 15mg', ', min_age_years', ', 12');
  // 60 clean filler products for large-cart tests (distinct generics/classes).
  for (let i = 1; i <= 60; i += 1) {
    prod(`S-FILL-${i}`, `FILLER ${i}`, `Fillercompound${i} 10mg`);
  }
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  dbq("UPDATE settings SET shop_type = 'pharmacy' WHERE id = 1;");
  const adminHash = dbq("SELECT password FROM users WHERE email='admin@example.com';");
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST STRESS CASHIER','stress-cashier@karobar.test','${adminHash}','active');`);
  const cashierId = Number(dbq("SELECT id FROM users WHERE email='stress-cashier@karobar.test';"));
  for (const perm of ['sale-invoice.create', 'sale-invoice.update', 'sale-invoice.view', 'barcode-pos.create', 'customer.view']) {
    const pid = Number(dbq(`SELECT id FROM permissions WHERE name='${perm}';`));
    dbq(`INSERT INTO model_has_permissions (permission_id, model_type, model_id) VALUES (${pid}, 'App\\Models\\User', ${cashierId});`);
  }
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  dbq(`INSERT INTO operator_pins (owner_type, owner_id, module, pin_hash) VALUES ('user', ${adminId}, 'sale_invoice', '${bcrypt.hashSync('2468', 10)}');`);
  adminToken = await login('admin@example.com', 'password');
  cashierToken = await login('stress-cashier@karobar.test', 'password');
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  const mkCust = async (name, phone, extra = {}) => {
    const r = await api(adminToken, '/api/customers', { method: 'POST', body: { name, phone, ...extra } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json.id;
  };
  cleanCustId = await mkCust('TEST STRESS CLEAN', '03007770001', { date_of_birth: '1990-01-01' });
  allergyCustId = await mkCust('TEST STRESS ALLERGY', '03007770002', { date_of_birth: '1985-01-01' });
  breastId = await mkCust('TEST STRESS BREASTFEEDING', '03007770003', { date_of_birth: '1998-01-01', pregnancy_status: 'breastfeeding' });
  elderlyId = await mkCust('TEST STRESS ELDERLY', '03007770004', { date_of_birth: '1940-01-01' });
  const put = await api(adminToken, `/api/customers/${allergyCustId}/allergies`, {
    method: 'PUT',
    body: {
      allergies: [
        { allergen: 'Penicillins', allergen_type: 'drug_class', severity: 'severe', reaction: 'anaphylaxis' },
        { allergen: 'Peanuts', allergen_type: 'food', severity: 'severe', reaction: 'swelling' },
        { allergen: 'Ibuprofen', allergen_type: 'drug', severity: 'moderate', reaction: 'wheeze' },
      ],
    },
  });
  assert.equal(put.status, 200, JSON.stringify(put.json));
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

test('default Off = old behaviour on retail/wholesale/POS/API/draft (no warning, no block)', async () => {
  const sys = await api(adminToken, '/api/sale-system');
  assert.equal(sys.json.clinical_check_mode, 'off');
  const shapes = [
    saleBody('S-AMOX', { customer_id: allergyCustId }),
    saleBody('S-AMOX', { customer_id: allergyCustId, sale_type: 'wholesale' }),
    { ...saleBody('S-AMOX', { customer_id: allergyCustId }), remarks: 'High-Speed Barcode POS Checkout', cash_given: 100 },
    saleBody(['S-WARF', 'S-BRU']),
  ];
  for (const body of shapes) {
    const r = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(r.json.clinical_warning, undefined);
    assert.equal(r.json.clinical_findings, undefined);
  }
  const draft = await api(cashierToken, '/api/invoice-drafts', {
    method: 'POST', body: { type: 'sale_retail', payload: saleBody('S-AMOX', { customer_id: allergyCustId }) },
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.json));
  const posted = await api(cashierToken, `/api/invoice-drafts/${draft.json.id}/post`, { method: 'POST', body: {} });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
});

test('Warn: completes with warning on every path incl draft-convert; clean cart silent', async () => {
  await setMode('warn');
  const shapes = [
    saleBody('S-AMOX', { customer_id: allergyCustId }),
    saleBody('S-AMOX', { customer_id: allergyCustId, sale_type: 'wholesale' }),
    { ...saleBody('S-AMOX', { customer_id: allergyCustId }), remarks: 'High-Speed Barcode POS Checkout', cash_given: 100 },
  ];
  for (const body of shapes) {
    const r = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.ok(r.json.clinical_warning?.findings?.length >= 1, JSON.stringify(r.json));
  }
  const draft = await api(cashierToken, '/api/invoice-drafts', {
    method: 'POST', body: { type: 'sale_retail', payload: saleBody('S-AMOX', { customer_id: allergyCustId }) },
  });
  const posted = await api(cashierToken, `/api/invoice-drafts/${draft.json.id}/post`, { method: 'POST', body: {} });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  const clean = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody('S-PAN') });
  assert.equal(clean.status, 201);
  assert.equal(clean.json.clinical_warning, undefined);
});

test('Enforce: blocked on every path incl draft-convert, nothing created; draft survives for override', async () => {
  await setMode('enforce');
  const before = Number(dbq('SELECT COUNT(*) FROM sale_invoices;'));
  const shapes = [
    saleBody('S-AMOX', { customer_id: allergyCustId }),
    saleBody('S-AMOX', { customer_id: allergyCustId, sale_type: 'wholesale' }),
    { ...saleBody('S-AMOX', { customer_id: allergyCustId }), remarks: 'High-Speed Barcode POS Checkout', cash_given: 100 },
  ];
  for (const body of shapes) {
    const r = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body });
    assert.equal(r.status, 422, JSON.stringify(r.json));
    assert.equal(r.json.requires_clinical_override, true);
  }
  const draft = await api(cashierToken, '/api/invoice-drafts', {
    method: 'POST', body: { type: 'sale_retail', payload: saleBody('S-AMOX', { customer_id: allergyCustId }) },
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.json));
  const blocked = await api(cashierToken, `/api/invoice-drafts/${draft.json.id}/post`, { method: 'POST', body: {} });
  assert.equal(blocked.status, 422, JSON.stringify(blocked.json));
  assert.equal(blocked.json.requires_clinical_override, true);
  assert.equal(Number(dbq('SELECT COUNT(*) FROM sale_invoices;')), before);
  // Same draft posts with manager override forwarded.
  const posted = await api(cashierToken, `/api/invoice-drafts/${draft.json.id}/post`, {
    method: 'POST',
    body: { clinical_override: true, clinical_override_reason: 'prescriber confirmed', clinical_override_pin: '2468' },
  });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  const audit = dbq(`SELECT detail FROM actor_events WHERE action='clinical_override' AND entity_id=${posted.json.id};`);
  assert.match(audit, /prescriber confirmed/);
});

test('allergy: class allergy direct, beta-lactam cross to ceph + carbapenem, NSAID cross, food never blocks', async () => {
  const direct = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('S-AMOX', { customer_id: allergyCustId }),
  });
  assert.equal(direct.status, 422);
  assert.ok(findingsOf(direct).some((f) => f.type === 'allergy' && f.severity === 'contraindicated'));
  for (const code of ['S-CEF', 'S-MERO']) {
    const cross = await api(cashierToken, '/api/sale-invoices', {
      method: 'POST', body: saleBody(code, { customer_id: allergyCustId }),
    });
    assert.equal(cross.status, 422, `${code} ${JSON.stringify(cross.json)}`);
    assert.ok(findingsOf(cross).some((f) => f.type === 'allergy_cross_reactivity'), code);
  }
  // Ibuprofen allergy -> diclofenac (same NSAID class) cross-reactivity.
  const nsaid = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('S-DICLO', { customer_id: allergyCustId }),
  });
  assert.equal(nsaid.status, 422, JSON.stringify(nsaid.json));
  assert.ok(findingsOf(nsaid).length >= 1);
  // Food allergy (peanuts) + clean drug: no block.
  const food = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('S-PAN', { customer_id: allergyCustId }),
  });
  assert.equal(food.status, 201, JSON.stringify(food.json));
});

test('interaction categories: every seeded family sampled blocks in enforce', async () => {
  const pairs = [
    [['S-WARF', 'S-ASP'], 'major'],        // drug-drug anticoagulant
    [['S-WARF', 'S-BRU'], 'major'],        // drug-class NSAID
    [['S-CLARI', 'S-SIMVA'], 'contraindicated'], // antibiotic-statin
    [['S-SERT', 'S-PHEN'], 'contraindicated'],   // SSRI+MAOI class-class
    [['S-SILD', 'S-GTN'], 'contraindicated'],    // PDE5+nitrate class-class
    [['S-ALP', 'S-MORPH'], 'major'],       // benzo+opioid
    [['S-ENA', 'S-LOS'], 'major'],         // ACE+ARB (clean cust: not pregnancy)
    [['S-MTX', 'S-TMP'], 'contraindicated'],
    [['S-CLOPI', 'S-OME'], 'major'],
    [['S-LITH', 'S-DICLO'], 'major'],
  ];
  for (const [codes, sev] of pairs) {
    const r = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(codes) });
    assert.equal(r.status, 422, `${codes} ${JSON.stringify(r.json)}`);
    const f = findingsOf(r).find((x) => x.type === 'interaction');
    assert.ok(f, `${codes} interaction finding`);
    assert.equal(f.severity, sev, `${codes} severity`);
    assert.equal(f.products.length, 2, `${codes} products`);
  }
  // Single members alone do not block.
  for (const code of ['S-WARF', 'S-SIMVA', 'S-SILD', 'S-LOS']) {
    const r = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(code) });
    assert.equal(r.status, 201, `${code} alone ${JSON.stringify(r.json)}`);
  }
});

test('duplicate therapy: same class different generic; same product twice is not duplicate', async () => {
  const dupClass = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(['S-CET', 'S-LOR']),
  });
  assert.equal(dupClass.status, 422, JSON.stringify(dupClass.json));
  assert.ok(findingsOf(dupClass).some((f) => f.type === 'duplicate_therapy'));
  // Same product twice: rejected by stock validation, NOT a clinical block.
  const sameTwice = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(['S-PAN', 'S-PAN']),
  });
  assert.notEqual(sameTwice.json.requires_clinical_override, true, JSON.stringify(sameTwice.json));
});

test('pregnancy + breastfeeding + age min/max (customer record and payload)', async () => {
  const bf = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('S-ISO', { customer_id: breastId }),
  });
  assert.equal(bf.status, 422, JSON.stringify(bf.json));
  assert.ok(findingsOf(bf).some((f) => ['breastfeeding', 'pregnancy'].includes(f.type)),
    JSON.stringify(findingsOf(bf)));
  const pregPayload = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('S-ISO', { is_pregnant: true }),
  });
  assert.equal(pregPayload.status, 422);
  assert.ok(findingsOf(pregPayload).some((f) => f.type === 'pregnancy' && f.severity === 'contraindicated'));
  // Leading-salt generic (Sodium Valproate) must still infer valproate.
  const valp = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('S-VALP', { is_pregnant: true }),
  });
  assert.equal(valp.status, 422, JSON.stringify(valp.json));
  assert.ok(findingsOf(valp).some((f) => f.type === 'pregnancy'));
  // Age max: elderly (86) vs max 65 product; adult clean customer passes.
  const tooOld = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('S-GERI', { customer_id: elderlyId }),
  });
  assert.equal(tooOld.status, 422, JSON.stringify(tooOld.json));
  assert.ok(findingsOf(tooOld).some((f) => f.type === 'age_contraindication'));
  const okAge = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('S-GERI'),
  });
  assert.equal(okAge.status, 201, JSON.stringify(okAge.json));
  const tooOldPayload = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('S-GERI', { patient_age_years: 70 }),
  });
  assert.equal(tooOldPayload.status, 422);
  const tooYoungPayload = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('S-KID', { patient_age_years: 6 }),
  });
  assert.equal(tooYoungPayload.status, 422);
});

test('walk-in (no customer): interaction still blocks, allergy skipped, clean passes', async () => {
  const inter = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(['S-WARF', 'S-BRU'], { customer_id: null }),
  });
  assert.equal(inter.status, 422, JSON.stringify(inter.json));
  const amox = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('S-AMOX', { customer_id: null }),
  });
  assert.equal(amox.status, 201, JSON.stringify(amox.json));
});

test('edited rules take effect immediately: deactivate seed, custom rule, reactivate', async () => {
  const rules = await api(adminToken, '/api/clinical/interaction-rules');
  const warfNsaid = rules.json.data.find((r) => r.drug_a === 'nsaid' && r.drug_b === 'warfarin');
  assert.ok(warfNsaid);
  const off = await api(adminToken, `/api/clinical/interaction-rules/${warfNsaid.id}`, {
    method: 'PUT', body: { is_active: false },
  });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  const allowed = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(['S-WARF', 'S-BRU']),
  });
  assert.equal(allowed.status, 201, JSON.stringify(allowed.json));
  const on = await api(adminToken, `/api/clinical/interaction-rules/${warfNsaid.id}`, {
    method: 'PUT', body: { is_active: true },
  });
  assert.equal(on.status, 200);
  const blockedAgain = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(['S-WARF', 'S-BRU']),
  });
  assert.equal(blockedAgain.status, 422);
  // Custom rule: paracetamol + cetirizine (normally clean) blocks once added.
  const custom = await api(adminToken, '/api/clinical/interaction-rules', {
    method: 'POST',
    body: { drug_a: 'paracetamol', drug_b: 'cetirizine', severity: 'moderate', message: 'Shop rule: avoid together.' },
  });
  assert.equal(custom.status, 201, JSON.stringify(custom.json));
  const customBlocked = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(['S-PAN', 'S-CET']),
  });
  assert.equal(customBlocked.status, 422, JSON.stringify(customBlocked.json));
  assert.ok(findingsOf(customBlocked).some((f) => /Shop rule/.test(f.message)));
  const del = await api(adminToken, `/api/clinical/interaction-rules/${custom.json.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  const cleanAgain = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(['S-PAN', 'S-CET']),
  });
  assert.equal(cleanAgain.status, 201, JSON.stringify(cleanAgain.json));
});

test('override refusals: cashier alone, wrong PIN, wrong supervisor password, blank reason', async () => {
  const base = { customer_id: allergyCustId, clinical_override: true, clinical_override_reason: 'checked' };
  const attempts = [
    { ...base }, // cashier alone
    { ...base, clinical_override_pin: '0000' },
    { ...base, supervisor_password: 'wrong-password' },
    { customer_id: allergyCustId, clinical_override: true, clinical_override_reason: '  ', clinical_override_pin: '2468' },
    { customer_id: allergyCustId, clinical_override_pin: '2468', clinical_override_reason: 'no flag' },
  ];
  const before = Number(dbq('SELECT COUNT(*) FROM sale_invoices;'));
  for (const extra of attempts) {
    const r = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody('S-AMOX', extra) });
    assert.ok([403, 422].includes(r.status), `${JSON.stringify(extra)} -> ${r.status}`);
  }
  assert.equal(Number(dbq('SELECT COUNT(*) FROM sale_invoices;')), before);
  const ok = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody('S-AMOX', { ...base, clinical_override_pin: '2468' }),
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const audit = dbq(`SELECT detail FROM actor_events WHERE action='clinical_override' AND entity_id=${ok.json.id};`);
  assert.match(audit, /checked/);
  assert.match(audit, /contraindicated/);
});

test('no false block: 60-item clean cart in enforce; findings sorted contraindicated first', async () => {
  const codes = Array.from({ length: 60 }, (_, i) => `S-FILL-${i + 1}`);
  const r = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(codes) });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  assert.equal(r.json.clinical_warning, undefined);
  // Mixed severities: allergy contraindicated + duplicate moderate.
  const mixed = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(['S-CET', 'S-LOR', 'S-AMOX'], { customer_id: allergyCustId }),
  });
  assert.equal(mixed.status, 422);
  assert.equal(findingsOf(mixed)[0].severity, 'contraindicated');
});

test('performance: 60-item cart + customer with 40 allergies stays fast', async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({
    allergen: `Allergen${i}`, allergen_type: 'drug', severity: 'moderate',
  }));
  many.push({ allergen: 'Penicillins', allergen_type: 'drug_class', severity: 'severe' });
  const put = await api(adminToken, `/api/customers/${allergyCustId}/allergies`, {
    method: 'PUT', body: { allergies: many },
  });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  const codes = Array.from({ length: 60 }, (_, i) => `S-FILL-${i + 1}`);
  const t0 = Date.now();
  const r = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(codes, { customer_id: allergyCustId }),
  });
  const elapsed = Date.now() - t0;
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  assert.ok(elapsed < 5000, `60-item sale took ${elapsed}ms`);
  console.log(`  [perf] 60-item cart + 41 allergies: ${elapsed}ms`);
  // Blocked path with the big allergy list also fast + still catches penicillin.
  const t1 = Date.now();
  const blocked = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody([...codes.slice(0, 59), 'S-AMOX'], { customer_id: allergyCustId }),
  });
  const elapsed2 = Date.now() - t1;
  assert.equal(blocked.status, 422);
  assert.ok(elapsed2 < 5000, `blocked 60-item sale took ${elapsed2}ms`);
  console.log(`  [perf] blocked 60-item cart: ${elapsed2}ms`);
});

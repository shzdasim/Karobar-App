// Clinical checks (gap #6, 2026-12-14): allergy (+ cross-reactivity),
// interaction rules, duplicate therapy, pregnancy and age checks on sale
// create/update, off/warn/enforce modes, manager override (PIN /
// supervisor password) audited as a critical actor event, interaction
// rules CRUD and customer allergies CRUD.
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
const SERVER_PORT = 3446;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `clinical-${process.pid}-`));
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
let customerId; let pregnantId; let childId;
let amoxId; let cefId; let warfId; let brufenId; let panadolId;
let panadolExtraId; let enalaprilId; let aspirinId; let coughId;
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
function saleBody(productIds, extra = {}) {
  const ids = Array.isArray(productIds) ? productIds : [productIds];
  const total = ids.length * 100;
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: '2026-12-14', payment_method: 'cash',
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

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST CLIN CAT');
       INSERT INTO brands (name) VALUES ('TEST CLIN BRAND');
       INSERT INTO suppliers (name) VALUES ('TEST CLIN SUPPLIER');`);
  catId = Number(dbq("SELECT id FROM categories WHERE name='TEST CLIN CAT';"));
  brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST CLIN BRAND';"));
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST CLIN SUPPLIER';"));
  const prod = (code, name, formulation, barcode, extra = '') => dbq(
    `INSERT INTO products (product_code, name, formulation, pack_size, quantity, pack_purchase_price, pack_sale_price,
       unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price,
       category_id, brand_id, supplier_id, barcode, narcotic, drug_schedule ${extra ? `, ${extra.split('=')[0]}` : ''})
     VALUES ('${code}','${name}','${formulation}',10,100000,50,100,5,10,90,9,${catId},${brandId},${supplierId},'${barcode}','no','otc' ${extra ? `, ${extra.split('=')[1]}` : ''});`);
  prod('CLIN-AMOX', 'AMOXIL 250MG', 'Amoxicillin Trihydrate 250mg', '882001', "drug_class='penicillin'");
  prod('CLIN-CEF', 'CEFALEXIN 500MG', 'Cefalexin 500mg', '882002');
  prod('CLIN-WARF', 'WARFARIN 5MG', 'Warfarin Sodium 5mg', '882003');
  prod('CLIN-BRU', 'BRUFEN 400MG', 'Ibuprofen 400mg', '882004');
  prod('CLIN-PAN', 'PANADOL 500MG', 'Paracetamol 500mg', '882005');
  prod('CLIN-PANX', 'PANADOL EXTRA', 'Paracetamol 500mg + Caffeine 65mg', '882006');
  prod('CLIN-ENA', 'ENALAPRIL 10MG', 'Enalapril Maleate 10mg', '882007');
  prod('CLIN-ASP', 'ASPIRIN 75MG', 'Aspirin 75mg', '882008');
  prod('CLIN-COUGH', 'COUGH SYRUP', 'Dextromethorphan 15mg', '882009');
  const idOf = (code) => Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  amoxId = idOf('CLIN-AMOX'); cefId = idOf('CLIN-CEF'); warfId = idOf('CLIN-WARF');
  brufenId = idOf('CLIN-BRU'); panadolId = idOf('CLIN-PAN');
  panadolExtraId = idOf('CLIN-PANX'); enalaprilId = idOf('CLIN-ENA');
  aspirinId = idOf('CLIN-ASP'); coughId = idOf('CLIN-COUGH');
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  dbq("UPDATE settings SET shop_type = 'pharmacy' WHERE id = 1;");
  // Cashier: sale create/update/view only, NO clinical-override permission.
  const adminHash = dbq("SELECT password FROM users WHERE email='admin@example.com';");
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST CLIN CASHIER','clin-cashier@karobar.test','${adminHash}','active');`);
  const cashierId = Number(dbq("SELECT id FROM users WHERE email='clin-cashier@karobar.test';"));
  for (const perm of ['sale-invoice.create', 'sale-invoice.update', 'sale-invoice.view', 'barcode-pos.create', 'customer.view']) {
    const pid = Number(dbq(`SELECT id FROM permissions WHERE name='${perm}';`));
    assert.ok(pid, `permission ${perm} seeded`);
    dbq(`INSERT INTO model_has_permissions (permission_id, model_type, model_id) VALUES (${pid}, 'App\\Models\\User', ${cashierId});`);
  }
  assert.ok(Number(dbq("SELECT id FROM permissions WHERE name='sale-invoice.clinical-override';")),
    'clinical-override permission seeded');
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const pinHash = bcrypt.hashSync('2468', 10);
  dbq(`INSERT INTO operator_pins (owner_type, owner_id, module, pin_hash) VALUES ('user', ${adminId}, 'sale_invoice', '${pinHash}');`);
  adminToken = await login('admin@example.com', 'password');
  cashierToken = await login('clin-cashier@karobar.test', 'password');
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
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

test('customer/product clinical fields, rules seed + CRUD, allergies CRUD', async () => {
  const sys = await api(adminToken, '/api/sale-system');
  assert.equal(sys.json.clinical_check_mode, 'off');
  const badMode = await api(adminToken, '/api/settings', { method: 'POST', body: { clinical_check_mode: 'strict' } });
  assert.equal(badMode.status, 422, JSON.stringify(badMode.json));

  // Customer create/update accept DOB + pregnancy_status.
  const cust = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: { name: 'TEST CLIN CUSTOMER', phone: '03006666666', date_of_birth: '1990-05-01', pregnancy_status: 'not pregnant' },
  });
  assert.equal(cust.status, 201, JSON.stringify(cust.json));
  customerId = cust.json.id;
  assert.equal(String(cust.json.date_of_birth).slice(0, 10), '1990-05-01');
  assert.equal(cust.json.pregnancy_status, 'not_pregnant');
  const badDob = await api(adminToken, '/api/customers', {
    method: 'POST', body: { name: 'TEST CLIN BAD DOB', date_of_birth: '2999-01-01' },
  });
  assert.equal(badDob.status, 422, JSON.stringify(badDob.json));
  const preg = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: { name: 'TEST CLIN PREGNANT', phone: '03006666667', date_of_birth: '1995-03-01', pregnancy_status: 'pregnant' },
  });
  assert.equal(preg.status, 201, JSON.stringify(preg.json));
  pregnantId = preg.json.id;
  const child = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: { name: 'TEST CLIN CHILD', phone: '03006666668', date_of_birth: '2020-01-01' },
  });
  assert.equal(child.status, 201, JSON.stringify(child.json));
  childId = child.json.id;

  // Product create/update accept clinical fields.
  const prodRes = await api(adminToken, '/api/products', {
    method: 'POST',
    body: {
      product_code: 'CLIN-API', name: 'CLIN API PRODUCT', formulation: 'Isotretinoin 10mg',
      pack_size: 10, quantity: 1000, category_id: catId, brand_id: brandId,
      supplier_id: supplierId, barcode: '882099', narcotic: 'no',
      drug_class: 'retinoid', pregnancy_warning: 'contraindicated',
      min_age_years: 12, max_age_years: 99,
      unit_purchase_price: 5, unit_sale_price: 10, pack_purchase_price: 50, pack_sale_price: 100,
    },
  });
  assert.equal(prodRes.status, 201, JSON.stringify(prodRes.json));
  assert.equal(prodRes.json.drug_class, 'retinoid');
  assert.equal(prodRes.json.pregnancy_warning, 'contraindicated');
  assert.equal(Number(prodRes.json.min_age_years), 12);
  const badAge = await api(adminToken, `/api/products/${coughId}`, {
    method: 'PUT',
    body: {
      product_code: 'CLIN-COUGH', name: 'COUGH SYRUP', pack_size: 10,
      category_id: catId, brand_id: brandId, supplier_id: supplierId,
      barcode: '882009', narcotic: 'no', min_age_years: 12, max_age_years: 6,
    },
  });
  assert.equal(badAge.status, 422, JSON.stringify(badAge.json));
  const coughUpd = await api(adminToken, `/api/products/${coughId}`, {
    method: 'PUT',
    body: {
      product_code: 'CLIN-COUGH', name: 'COUGH SYRUP', formulation: 'Dextromethorphan 15mg',
      pack_size: 10, category_id: catId, brand_id: brandId, supplier_id: supplierId,
      barcode: '882009', narcotic: 'no', min_age_years: 12,
    },
  });
  assert.equal(coughUpd.status, 200, JSON.stringify(coughUpd.json));
  assert.equal(Number(coughUpd.json.min_age_years), 12);

  // Interaction rules: seeded, editable, cashier cannot write.
  const rules = await api(cashierToken, '/api/clinical/interaction-rules');
  assert.equal(rules.status, 200, JSON.stringify(rules.json));
  assert.ok(rules.json.total >= 20, `seeded rules present (${rules.json.total})`);
  assert.match(rules.json.seed_note, /Limited local seed/);
  assert.ok(rules.json.data.some((r) => r.drug_a === 'nsaid' && r.drug_b === 'warfarin'
    && r.source === 'seed'));
  const cashierWrite = await api(cashierToken, '/api/clinical/interaction-rules', {
    method: 'POST', body: { drug_a: 'metformin', drug_b: 'iohexol' },
  });
  assert.equal(cashierWrite.status, 403, JSON.stringify(cashierWrite.json));
  const created = await api(adminToken, '/api/clinical/interaction-rules', {
    method: 'POST',
    body: {
      drug_a: 'Metformin 500mg', drug_b: 'iohexol', severity: 'major',
      message: 'Metformin + contrast: lactic acidosis risk.',
      recommendation: 'Withhold metformin around contrast studies.',
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.drug_a, 'iohexol'); // canonical order
  assert.equal(created.json.drug_b, 'metformin');
  const dup = await api(adminToken, '/api/clinical/interaction-rules', {
    method: 'POST', body: { drug_a: 'iohexol', drug_b: 'metformin' },
  });
  assert.equal(dup.status, 422, JSON.stringify(dup.json));
  const updated = await api(adminToken, `/api/clinical/interaction-rules/${created.json.id}`, {
    method: 'PUT', body: { severity: 'moderate', is_active: false },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.json));
  assert.equal(updated.json.severity, 'moderate');
  assert.equal(updated.json.is_active, false);
  const deleted = await api(adminToken, `/api/clinical/interaction-rules/${created.json.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
  const afterDelete = await api(adminToken, '/api/clinical/interaction-rules');
  assert.ok(!afterDelete.json.data.some((r) => r.id === created.json.id));

  // Allergies CRUD (replace-all PUT).
  const put = await api(adminToken, `/api/customers/${customerId}/allergies`, {
    method: 'PUT',
    body: {
      allergies: [{
        allergen: 'Amoxicillin', allergen_type: 'drug', severity: 'severe',
        reaction: 'rash and swelling', notes: 'since 2020',
      }],
    },
  });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.equal(put.json.allergies.length, 1);
  assert.equal(put.json.allergies[0].allergen, 'Amoxicillin');
  const got = await api(cashierToken, `/api/customers/${customerId}/allergies`);
  assert.equal(got.status, 200, JSON.stringify(got.json));
  assert.equal(got.json.allergies[0].reaction, 'rash and swelling');
  const badAllergy = await api(adminToken, `/api/customers/${customerId}/allergies`, {
    method: 'PUT', body: { allergies: [{ allergen: 'X', allergen_type: 'bogus' }] },
  });
  assert.equal(badAllergy.status, 422, JSON.stringify(badAllergy.json));
  // Frontend aliases: drug_class -> class, food/environment -> other.
  const alias = await api(adminToken, `/api/customers/${customerId}/allergies`, {
    method: 'PUT',
    body: {
      allergies: [
        { allergen: 'Amoxicillin', allergen_type: 'drug', severity: 'severe', reaction: 'rash and swelling', notes: 'since 2020' },
        { allergen: 'Penicillins', allergen_type: 'drug_class', severity: 'severe' },
        { allergen: 'Peanuts', allergen_type: 'food', severity: 'moderate' },
      ],
    },
  });
  assert.equal(alias.status, 200, JSON.stringify(alias.json));
  assert.deepEqual(alias.json.allergies.map((a) => a.allergen_type), ['drug', 'class', 'other']);
  const restore = await api(adminToken, `/api/customers/${customerId}/allergies`, {
    method: 'PUT',
    body: { allergies: [{ allergen: 'Amoxicillin', allergen_type: 'drug', severity: 'severe', reaction: 'rash and swelling', notes: 'since 2020' }] },
  });
  assert.equal(restore.status, 200, JSON.stringify(restore.json));
  const cashierPut = await api(cashierToken, `/api/customers/${customerId}/allergies`, {
    method: 'PUT', body: { allergies: [] },
  });
  assert.equal(cashierPut.status, 403, JSON.stringify(cashierPut.json));
});

test('modes: off allows silently, warn allows with clinical_warning, then enforce', async () => {
  const off = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(amoxId) });
  assert.equal(off.status, 201, JSON.stringify(off.json));
  assert.equal(off.json.clinical_warning, undefined);
  await setMode('warn');
  const warn = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(amoxId) });
  assert.equal(warn.status, 201, JSON.stringify(warn.json));
  assert.ok(warn.json.clinical_warning, JSON.stringify(warn.json));
  const f = warn.json.clinical_warning.findings[0];
  assert.equal(f.type, 'allergy');
  assert.equal(f.severity, 'contraindicated');
  assert.match(f.message, /AMOXIL/);
  assert.ok(f.recommendation.length > 10);
  assert.deepEqual(warn.json.clinical_findings, warn.json.clinical_warning.findings);
  await setMode('enforce');
});

test('enforce: allergy + cross-reactivity blocked on retail/wholesale/POS shapes', async () => {
  const before = dbq('SELECT COUNT(*) FROM sale_invoices;');
  const r = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(amoxId) });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.equal(r.json.requires_clinical_override, true);
  assert.equal(r.json.clinical_findings[0].type, 'allergy');
  assert.match(r.json.message, /Clinical check/);
  // Cross-reactivity: penicillin-allergic (amoxicillin) + cephalosporin.
  const cross = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(cefId) });
  assert.equal(cross.status, 422, JSON.stringify(cross.json));
  assert.equal(cross.json.clinical_findings[0].type, 'allergy_cross_reactivity');
  assert.equal(cross.json.clinical_findings[0].severity, 'major');
  const wholesale = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(amoxId, { sale_type: 'wholesale' }),
  });
  assert.equal(wholesale.status, 422, JSON.stringify(wholesale.json));
  const pos = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: { ...saleBody(amoxId), remarks: 'High-Speed Barcode POS Checkout', cash_given: 100 },
  });
  assert.equal(pos.status, 422, JSON.stringify(pos.json));
  assert.equal(dbq('SELECT COUNT(*) FROM sale_invoices;'), before);
  // Clean product unaffected.
  const clean = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body: saleBody(panadolId) });
  assert.equal(clean.status, 201, JSON.stringify(clean.json));
  assert.equal(clean.json.clinical_warning, undefined);
});

test('enforce: interaction + duplicate therapy', async () => {
  const inter = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody([warfId, brufenId], { customer_id: pregnantId, is_pregnant: false }),
  });
  assert.equal(inter.status, 422, JSON.stringify(inter.json));
  const interFinding = inter.json.clinical_findings.find((f) => f.type === 'interaction');
  assert.ok(interFinding, JSON.stringify(inter.json.clinical_findings));
  assert.equal(interFinding.severity, 'major');
  assert.match(interFinding.message, /Warfarin \+ NSAID/);
  assert.equal(interFinding.products.length, 2);
  const dup = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody([panadolId, panadolExtraId]),
  });
  assert.equal(dup.status, 422, JSON.stringify(dup.json));
  const dupFinding = dup.json.clinical_findings.find((f) => f.type === 'duplicate_therapy');
  assert.ok(dupFinding, JSON.stringify(dup.json.clinical_findings));
  assert.match(dupFinding.message, /paracetamol/);
});

test('enforce: pregnancy (customer status + payload) and age (DOB + payload)', async () => {
  const preg = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(enalaprilId, { customer_id: pregnantId }),
  });
  assert.equal(preg.status, 422, JSON.stringify(preg.json));
  const pregFinding = preg.json.clinical_findings.find((f) => f.type === 'pregnancy');
  assert.ok(pregFinding, JSON.stringify(preg.json.clinical_findings));
  assert.equal(pregFinding.severity, 'contraindicated');
  const pregPayload = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(enalaprilId, { is_pregnant: true }),
  });
  assert.equal(pregPayload.status, 422, JSON.stringify(pregPayload.json));
  // Age from customer DOB (child born 2020, sale 2026-12-14 -> 6 years).
  const ageDob = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(aspirinId, { customer_id: childId }),
  });
  assert.equal(ageDob.status, 422, JSON.stringify(ageDob.json));
  assert.ok(ageDob.json.clinical_findings.some((f) => f.type === 'age_contraindication'));
  const ageMinDob = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(coughId, { customer_id: childId }),
  });
  assert.equal(ageMinDob.status, 422, JSON.stringify(ageMinDob.json));
  // Age from payload overrides adult customer record.
  const agePayload = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(coughId, { patient_age_years: 10 }),
  });
  assert.equal(agePayload.status, 422, JSON.stringify(agePayload.json));
  const ageOk = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(coughId, { patient_age_years: 13 }),
  });
  assert.equal(ageOk.status, 201, JSON.stringify(ageOk.json));
});

test('override: reason + manager PIN audited; cashier alone refused', async () => {
  const noReason = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(amoxId, { clinical_override: true, clinical_override_pin: '2468' }),
  });
  assert.equal(noReason.status, 422, JSON.stringify(noReason.json));
  assert.equal(noReason.json.requires_clinical_override, true);
  const selfOverride = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(amoxId, { clinical_override: true, clinical_override_reason: 'patient insists' }),
  });
  assert.equal(selfOverride.status, 403, JSON.stringify(selfOverride.json));
  assert.equal(selfOverride.json.requires_clinical_override, true);
  const wrongPin = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(amoxId, {
      clinical_override: true, clinical_override_reason: 'allergy record outdated',
      clinical_override_pin: '9999',
    }),
  });
  assert.equal(wrongPin.status, 403, JSON.stringify(wrongPin.json));
  const ok = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(amoxId, {
      clinical_override: true, clinical_override_reason: 'allergy record outdated, prescriber confirmed',
      clinical_override_pin: '2468',
    }),
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const audit = dbq(`SELECT detail FROM actor_events WHERE action='clinical_override' AND entity_id=${ok.json.id};`);
  assert.match(audit, /allergy record outdated/);
  assert.match(audit, /AMOXIL/);
  assert.match(audit, /contraindicated/);
  const ok2 = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(amoxId, {
      clinical_override: true, clinical_override_reason: 'manager approved by phone',
      supervisor_password: 'password',
    }),
  });
  assert.equal(ok2.status, 201, JSON.stringify(ok2.json));
});

test('update: edit into a finding blocked, override audited, warn returns warning', async () => {
  const created = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(panadolId),
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.id;
  const inv = await api(cashierToken, `/api/sale-invoices/${id}`);
  assert.equal(inv.status, 200);
  const editBody = { ...saleBody(amoxId), posted_number: inv.json.posted_number };
  const blocked = await api(cashierToken, `/api/sale-invoices/${id}`, { method: 'PUT', body: editBody });
  assert.equal(blocked.status, 422, JSON.stringify(blocked.json));
  assert.equal(blocked.json.requires_clinical_override, true);
  const ok = await api(cashierToken, `/api/sale-invoices/${id}`, {
    method: 'PUT',
    body: {
      ...editBody, clinical_override: true,
      clinical_override_reason: 'prescriber confirmed on phone', clinical_override_pin: '2468',
    },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const audit = dbq(`SELECT detail FROM actor_events WHERE action='clinical_override' AND entity_id=${id};`);
  assert.match(audit, /prescriber confirmed on phone/);
  await setMode('warn');
  const warnEdit = await api(cashierToken, `/api/sale-invoices/${id}`, { method: 'PUT', body: editBody });
  assert.equal(warnEdit.status, 200, JSON.stringify(warnEdit.json));
  assert.ok(warnEdit.json.clinical_warning, JSON.stringify(warnEdit.json));
  await setMode('enforce');
});

test('idempotent replay returns original, never re-checks or double-posts', async () => {
  const body = saleBody(amoxId, {
    idempotency_key: 'clin-idem-1', clinical_override: true,
    clinical_override_reason: 'prescriber confirmed', clinical_override_pin: '2468',
  });
  const first = await api(cashierToken, '/api/sale-invoices', { method: 'POST', body });
  assert.equal(first.status, 201, JSON.stringify(first.json));
  const count = dbq('SELECT COUNT(*) FROM sale_invoices;');
  // Replay without override fields (hash excludes them): original answers.
  const replay = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(amoxId, { idempotency_key: 'clin-idem-1' }),
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.json));
  assert.equal(replay.json.id, first.json.id);
  assert.equal(dbq('SELECT COUNT(*) FROM sale_invoices;'), count);
  // Blocked attempt does not burn the key: retry with override creates.
  const blocked = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(amoxId, { idempotency_key: 'clin-idem-2' }),
  });
  assert.equal(blocked.status, 422);
  const retry = await api(cashierToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(amoxId, {
      idempotency_key: 'clin-idem-2', clinical_override: true,
      clinical_override_reason: 'prescriber confirmed', clinical_override_pin: '2468',
    }),
  });
  assert.equal(retry.status, 201, JSON.stringify(retry.json));
});

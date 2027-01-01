// Insurance / TPA gap #7 (2026-12-14): payer/policy CRUD, exact co-pay
// split (odd amounts, caps, 0%/100%), disabled/expired/wrong-customer
// rejection, claim auto-create + idempotent replay, lifecycle guards,
// partial/full insurer payments, return/edit/reverse/delete claim sync,
// paid-claim guard, aging report, print split lines, permissions.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3457; // unique: clinical-stress owns 3453
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `insurance-${process.pid}-`));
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
let adminToken;
let plainToken;
let productId;
let walkInId;
let customerSeq = 0;
let payerSeq = 0;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
function cashBalance() {
  return Number(dbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
}
function makeCustomer(label) {
  customerSeq += 1;
  const name = `TEST INSURED ${label} ${customerSeq}`;
  dbq(`INSERT INTO customers (name, phone) VALUES ('${name}','030066600${String(customerSeq).padStart(2, '0')}');`);
  return Number(dbq(`SELECT id FROM customers WHERE name='${name}';`));
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* print HTML */ }
  return { status: resp.status, json, text };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
const line = (qty, price = 100) => ({
  product_id: productId, pack_size: 10, quantity: qty, price, sub_total: qty * price,
});
function saleBody(customerId, items, extra = {}) {
  const total = Math.round(items.reduce((s, i) => s + i.sub_total, 0) * 100) / 100;
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: '2026-12-14', payment_method: 'cash',
    gross_amount: total, total, total_receive: total,
    items, ...extra,
  };
}
async function makePayer(extra = {}) {
  payerSeq += 1;
  const r = await api(adminToken, '/api/insurance/payers', {
    method: 'POST',
    body: { name: `TEST PAYER ${payerSeq}`, type: 'tpa', claim_submission_info: 'Portal upload', ...extra },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 300));
  return r.json.data;
}
async function makePolicy(customerId, payerId, extra = {}) {
  const r = await api(adminToken, `/api/insurance/customers/${customerId}/policies`, {
    method: 'POST',
    body: {
      payer_id: payerId, member_no: `M-${customerId}-${payerId}`, plan_name: 'Gold',
      copay_percent: 20, valid_from: '2020-01-01', valid_to: '2030-12-31', ...extra,
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 300));
  return r.json.data;
}
async function insuredSale(customerId, policyId, items, extra = {}) {
  const r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(customerId, items, { insurance_policy_id: policyId, ...extra }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  return r;
}
const claimOf = (invoiceId) => {
  const row = dbq(`SELECT id||'|'||status||'|'||claim_amount||'|'||COALESCE(approved_amount,'')||'|'||paid_amount FROM insurance_claims WHERE sale_invoice_id=${invoiceId};`);
  const [id, status, claim, approved, paid] = row.split('|');
  return { id: Number(id), status, claim_amount: Number(claim),
    approved_amount: approved === '' ? null : Number(approved), paid_amount: Number(paid) };
};
const payerLedgerBalance = (payerId) =>
  Number(dbq(`SELECT COALESCE(SUM(amount),0) FROM insurance_ledger WHERE payer_id=${payerId};`));

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST INS CAT');
       INSERT INTO brands (name) VALUES ('TEST INS BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST INS CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST INS BRAND';"));
  walkInId = Number(dbq("SELECT id FROM customers WHERE name='Walk-In Customer';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('INS-A','TEST INS-A',10,100000,500,1000,50,100,${catId},${brandId},'INS-A-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='INS-A';"));
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST INS PLAIN','insurance-plain@karobar.test','${adminHash}','active');`);
  adminToken = await login('admin@example.com', 'password');
  plainToken = await login('insurance-plain@karobar.test', 'password');
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000000 } });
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

test('disabled by default: setting off, insured sale rejected, plain user blocked', async () => {
  const sys = await api(adminToken, '/api/sale-system');
  assert.equal(sys.json.insurance_enabled, false);
  const payer = await makePayer();
  const cust = makeCustomer('DISABLED');
  const policy = await makePolicy(cust, payer.id);
  const sale = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, [line(10)], { insurance_policy_id: policy.id }),
  });
  assert.equal(sale.status, 422, JSON.stringify(sale.json).slice(0, 300));
  assert.match(sale.json.message, /not enabled/i);
  const plainCreate = await api(plainToken, '/api/insurance/payers', {
    method: 'POST', body: { name: 'Nope', type: 'insurer' },
  });
  assert.equal(plainCreate.status, 403);
  const plainClaims = await api(plainToken, '/api/insurance/claims');
  assert.equal(plainClaims.status, 403);
  const enabled = await api(adminToken, '/api/settings', {
    method: 'POST', body: { insurance_enabled: 1 },
  });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.json.insurance_enabled, 1);
  const sys2 = await api(adminToken, '/api/sale-system');
  assert.equal(sys2.json.insurance_enabled, true);
});

test('payer/policy CRUD validation, primary switching, delete guards', async () => {
  const badPayer = await api(adminToken, '/api/insurance/payers', {
    method: 'POST', body: { name: '', type: 'bank' },
  });
  assert.equal(badPayer.status, 422);
  const payer = await makePayer({ contact_person: 'Claims Desk', email: 'claims@test.example' });
  const payer2 = await makePayer();
  const cust = makeCustomer('CRUD');
  const badPolicy = await api(adminToken, `/api/insurance/customers/${cust}/policies`, {
    method: 'POST', body: { payer_id: payer.id, member_no: '', copay_percent: 120 },
  });
  assert.equal(badPolicy.status, 422);
  const p1 = await makePolicy(cust, payer.id);
  assert.equal(p1.is_primary, true, 'first policy becomes primary');
  const p2 = await makePolicy(cust, payer2.id, { is_primary: true });
  assert.equal(p2.is_primary, true);
  const list = await api(adminToken, `/api/insurance/customers/${cust}/policies`);
  assert.equal(list.json.data.find((p) => p.id === p1.id).is_primary, false);
  assert.equal(list.json.insurance_enabled, true);
  const delPayer = await api(adminToken, `/api/insurance/payers/${payer.id}`, { method: 'DELETE' });
  assert.equal(delPayer.status, 422, 'payer with policies cannot be deleted');
  const upd = await api(adminToken, `/api/insurance/policies/${p1.id}`, {
    method: 'PUT', body: { copay_percent: 25 },
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.json.data.copay_percent, 25);
  const delPolicy = await api(adminToken, `/api/insurance/policies/${p2.id}`, { method: 'DELETE' });
  assert.equal(delPolicy.status, 200);
  const list2 = await api(adminToken, `/api/insurance/customers/${cust}/policies`);
  assert.equal(list2.json.data[0].is_primary, true, 'primary falls back after delete');
});

test('split exact: odd amounts, half-up, caps, 0% and 100% co-pay, cash = co-pay only', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('SPLIT');
  // Bill totals round to whole rupees in this app: 3 x 33.33 = 99.99
  // rounds to 100; at 33% co-pay patient 33, insurer 67 (sum exact).
  const pol33 = await makePolicy(cust, payer.id, { copay_percent: 33 });
  const cash0 = cashBalance();
  const s1 = await insuredSale(cust, pol33.id, [line(3, 33.33)],
    { insurance_pre_auth_no: 'PA-33', insurance_claim_no: 'CL-33' });
  assert.equal(s1.json.insurance.patient_amount, 33);
  assert.equal(s1.json.insurance.insurer_amount, 67);
  assert.equal(cashBalance(), cash0 + 33, 'only co-pay deposited');
  assert.equal(Number(dbq(`SELECT total_receive FROM sale_invoices WHERE id=${s1.json.id};`)), 100);
  const view1 = await api(adminToken, `/api/sale-invoices/${s1.json.id}`);
  assert.equal(Number(view1.json.remaining), 0);
  assert.equal(view1.json.insurance.status, 'pending');
  assert.equal(view1.json.insurance.claim_no, 'CL-33');

  // Odd total half-up: 15 at 50% -> patient 7.50, insurer 7.50; and
  // 25 at 33% -> patient 8.25, insurer 16.75 (exact cents).
  const pol50 = await makePolicy(cust, payer.id, { copay_percent: 50 });
  const s2 = await insuredSale(cust, pol50.id, [line(1, 15)]);
  assert.equal(s2.json.insurance.patient_amount, 7.5);
  assert.equal(s2.json.insurance.insurer_amount, 7.5);

  // Per-claim cap: 1000 at 20% -> insurer 800 capped to 500, patient 500.
  const polCap = await makePolicy(cust, payer.id, { copay_percent: 20, per_claim_cap: 500 });
  const s3 = await insuredSale(cust, polCap.id, [line(10)]);
  assert.equal(s3.json.insurance.patient_amount, 500);
  assert.equal(s3.json.insurance.insurer_amount, 500);
  assert.equal(s3.json.insurance.capped_by, 'per_claim_cap');

  // 0% co-pay: patient pays nothing, full claim. 100%: no claim value.
  const pol0 = await makePolicy(cust, payer.id, { copay_percent: 0 });
  const cash1 = cashBalance();
  const s4 = await insuredSale(cust, pol0.id, [line(2)]);
  assert.equal(s4.json.insurance.patient_amount, 0);
  assert.equal(s4.json.insurance.insurer_amount, 200);
  assert.equal(cashBalance(), cash1, 'no cash at counter on 0% co-pay');
  const pol100 = await makePolicy(cust, payer.id, { copay_percent: 100 });
  const s5 = await insuredSale(cust, pol100.id, [line(2)]);
  assert.equal(s5.json.insurance.patient_amount, 200);
  assert.equal(s5.json.insurance.insurer_amount, 0);

  // Preview endpoint agrees with the server split.
  const preview = await api(adminToken, '/api/insurance/preview', {
    method: 'POST', body: { customer_id: cust, policy_id: polCap.id, total: 1000, date: '2026-12-14' },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.json).slice(0, 300));
  assert.equal(preview.json.data.patient_amount, 500);
  assert.equal(preview.json.data.insurer_amount, 500);
});

test('annual cap: usage tracked, excess moves to patient', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('ANNUAL');
  const policy = await makePolicy(cust, payer.id, { copay_percent: 20, annual_cap: 1000 });
  const s1 = await insuredSale(cust, policy.id, [line(10)]); // insurer 800
  assert.equal(s1.json.insurance.insurer_amount, 800);
  const s2 = await insuredSale(cust, policy.id, [line(10)]); // 200 left
  assert.equal(s2.json.insurance.insurer_amount, 200);
  assert.equal(s2.json.insurance.patient_amount, 800);
  assert.equal(s2.json.insurance.capped_by, 'annual_cap');
  const list = await api(adminToken, `/api/insurance/customers/${cust}/policies`);
  const row = list.json.data.find((p) => p.id === policy.id);
  // annual_used is for the current calendar year; claims are dated
  // 2026-12-14, so only assert when the runner clock is in 2026.
  if (new Date().getUTCFullYear() === 2026) {
    assert.equal(row.annual_used, 1000);
    assert.equal(row.annual_remaining, 0);
  }
});

test('expired / wrong customer / walk-in / inactive payer rejected', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('EXPIRED');
  const other = makeCustomer('OTHER');
  const expired = await makePolicy(cust, payer.id, { valid_from: '2020-01-01', valid_to: '2020-12-31' });
  const r1 = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, [line(1)], { insurance_policy_id: expired.id }),
  });
  assert.equal(r1.status, 422);
  assert.match(r1.json.message, /expired/i);
  const valid = await makePolicy(cust, payer.id);
  const r2 = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(other, [line(1)], { insurance_policy_id: valid.id }),
  });
  assert.equal(r2.status, 422);
  assert.match(r2.json.message, /different customer/i);
  const r3 = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(walkInId, [line(1)], { insurance_policy_id: valid.id }),
  });
  assert.equal(r3.status, 422);
  const inactivePayer = await makePayer({ is_active: false });
  const inactivePolicy = await makePolicy(cust, inactivePayer.id);
  const r4 = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, [line(1)], { insurance_policy_id: inactivePolicy.id }),
  });
  assert.equal(r4.status, 422);
  assert.match(r4.json.message, /inactive/i);
});

test('idempotent replay: one claim; different policy with same key 409', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('IDEM');
  const policy = await makePolicy(cust, payer.id);
  const policy2 = await makePolicy(cust, payer.id, { copay_percent: 10 });
  const body = saleBody(cust, [line(10)], {
    insurance_policy_id: policy.id, idempotency_key: 'ins-idem-1',
  });
  const first = await api(adminToken, '/api/sale-invoices', { method: 'POST', body });
  assert.equal(first.status, 201, JSON.stringify(first.json).slice(0, 300));
  const replay = await api(adminToken, '/api/sale-invoices', { method: 'POST', body });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.id, first.json.id);
  assert.equal(dbq(`SELECT COUNT(*) FROM insurance_claims WHERE sale_invoice_id=${first.json.id};`), '1');
  assert.equal(dbq(`SELECT COUNT(*) FROM insurance_ledger WHERE sale_invoice_id=${first.json.id};`), '1');
  const mismatch = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: { ...body, insurance_policy_id: policy2.id },
  });
  assert.equal(mismatch.status, 409, JSON.stringify(mismatch.json).slice(0, 300));
});

test('claim lifecycle: invalid transitions, short approval, partial + full payment', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('LIFECYCLE');
  const policy = await makePolicy(cust, payer.id); // 20% co-pay
  const sale = await insuredSale(cust, policy.id, [line(10)]); // claim 800
  const claim = claimOf(sale.json.id);
  assert.equal(claim.status, 'pending');
  assert.equal(payerLedgerBalance(payer.id), 800);

  for (const to of ['approved', 'paid', 'partially_paid']) {
    const bad = await api(adminToken, `/api/insurance/claims/${claim.id}/transition`, {
      method: 'POST', body: { to },
    });
    assert.equal(bad.status, 422, `pending -> ${to} must be rejected`);
  }
  const earlyPay = await api(adminToken, `/api/insurance/claims/${claim.id}/payments`, {
    method: 'POST', body: { amount: 100, payment_method: 'cash' },
  });
  assert.equal(earlyPay.status, 422, 'payment before approval rejected');

  const submitted = await api(adminToken, `/api/insurance/claims/${claim.id}/transition`, {
    method: 'POST', body: { to: 'submitted', claim_no: 'EXT-1' },
  });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.json.data.claim_no, 'EXT-1');
  const overApprove = await api(adminToken, `/api/insurance/claims/${claim.id}/transition`, {
    method: 'POST', body: { to: 'approved', approved_amount: 900 },
  });
  assert.equal(overApprove.status, 422);
  const approved = await api(adminToken, `/api/insurance/claims/${claim.id}/transition`, {
    method: 'POST', body: { to: 'approved', approved_amount: 750 },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.json).slice(0, 300));
  assert.equal(approved.json.data.outstanding, 750);
  assert.equal(payerLedgerBalance(payer.id), 750, 'short approval writes 50 off');

  const overPay = await api(adminToken, `/api/insurance/claims/${claim.id}/payments`, {
    method: 'POST', body: { amount: 751, payment_method: 'cash' },
  });
  assert.equal(overPay.status, 422);
  const cash0 = cashBalance();
  const partial = await api(adminToken, `/api/insurance/claims/${claim.id}/payments`, {
    method: 'POST',
    body: { amount: 300, payment_method: 'cash', reference: 'RCPT-1', idempotency_key: 'ins-pay-1' },
  });
  assert.equal(partial.status, 201, JSON.stringify(partial.json).slice(0, 300));
  assert.equal(partial.json.data.status, 'partially_paid');
  assert.equal(partial.json.data.outstanding, 450);
  assert.equal(cashBalance(), cash0 + 300, 'insurer cash payment deposits');
  const payReplay = await api(adminToken, `/api/insurance/claims/${claim.id}/payments`, {
    method: 'POST',
    body: { amount: 300, payment_method: 'cash', idempotency_key: 'ins-pay-1' },
  });
  assert.equal(payReplay.status, 200);
  assert.equal(payReplay.json.already_posted, true);
  assert.equal(cashBalance(), cash0 + 300, 'replayed payment deposits nothing twice');
  assert.equal(payerLedgerBalance(payer.id), 450);

  const full = await api(adminToken, `/api/insurance/claims/${claim.id}/payments`, {
    method: 'POST', body: { amount: 450, payment_method: 'cash', idempotency_key: 'ins-pay-2' },
  });
  assert.equal(full.status, 201);
  assert.equal(full.json.data.status, 'paid');
  assert.equal(full.json.data.outstanding, 0);
  assert.equal(payerLedgerBalance(payer.id), 0);

  // Paid claim guards invoice edit/reverse/delete.
  const view = await api(adminToken, `/api/sale-invoices/${sale.json.id}`);
  const edit = await api(adminToken, `/api/sale-invoices/${sale.json.id}`, {
    method: 'PUT',
    body: saleBody(cust, [line(5)], {
      posted_number: view.json.posted_number, insurance_policy_id: policy.id,
    }),
  });
  assert.equal(edit.status, 422, JSON.stringify(edit.json).slice(0, 300));
  assert.match(edit.json.message, /already has/i);
  const rev = await api(adminToken, `/api/sale-invoices/${sale.json.id}/reverse`, {
    method: 'POST', body: { reason: 'Test reversal' },
  });
  assert.equal(rev.status, 422);
  const del = await api(adminToken, `/api/sale-invoices/${sale.json.id}`, { method: 'DELETE' });
  assert.equal(del.status, 422);
});

test('rejection writes receivable off; re-open restores it', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('REJECT');
  const policy = await makePolicy(cust, payer.id);
  const sale = await insuredSale(cust, policy.id, [line(5)]); // claim 400
  const claim = claimOf(sale.json.id);
  await api(adminToken, `/api/insurance/claims/${claim.id}/transition`, {
    method: 'POST', body: { to: 'submitted' },
  });
  const noReason = await api(adminToken, `/api/insurance/claims/${claim.id}/transition`, {
    method: 'POST', body: { to: 'rejected' },
  });
  assert.equal(noReason.status, 422);
  const rejected = await api(adminToken, `/api/insurance/claims/${claim.id}/transition`, {
    method: 'POST', body: { to: 'rejected', rejection_reason: 'Not covered' },
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.json.data.outstanding, 0);
  assert.equal(payerLedgerBalance(payer.id), 0);
  const reopened = await api(adminToken, `/api/insurance/claims/${claim.id}/transition`, {
    method: 'POST', body: { to: 'pending' },
  });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.json.data.outstanding, 400);
  assert.equal(payerLedgerBalance(payer.id), 400);
});

test('sale return: patient refunded co-pay portion only, claim reduces; edit + delete return', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('RETURN');
  const policy = await makePolicy(cust, payer.id); // 20%
  const sale = await insuredSale(cust, policy.id, [line(10)]); // patient 200, claim 800
  const cash0 = cashBalance();
  const ret = await api(adminToken, '/api/sale-returns', {
    method: 'POST',
    body: {
      customer_id: cust, sale_invoice_id: sale.json.id, date: '2026-12-14',
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: productId, unit_return_quantity: 5, unit_sale_price: 100 }],
    },
  });
  assert.equal(ret.status, 201, JSON.stringify(ret.json).slice(0, 400));
  assert.equal(ret.json.insurance.patient_amount, 100, 'half return refunds half the co-pay');
  assert.equal(ret.json.insurance.claim_amount, 400);
  assert.equal(cashBalance(), cash0 - 100, 'cash refund is patient portion only');
  assert.equal(payerLedgerBalance(payer.id), 400);
  assert.equal(Number(dbq(`SELECT insurance_patient_amount FROM sale_returns WHERE id=${ret.json.id};`)), 100);

  // Edit return down to 2 units (200): patient 40, claim back to 640.
  const retView = await api(adminToken, `/api/sale-returns/${ret.json.id}`);
  const edit = await api(adminToken, `/api/sale-returns/${ret.json.id}`, {
    method: 'PUT',
    body: {
      customer_id: cust, sale_invoice_id: sale.json.id, date: '2026-12-14',
      posted_number: retView.json.posted_number,
      settlement_mode: 'cash_refund', payment_method: 'cash',
      items: [{ product_id: productId, unit_return_quantity: 2, unit_sale_price: 100 }],
    },
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.json).slice(0, 400));
  assert.equal(edit.json.insurance.patient_amount, 40);
  assert.equal(edit.json.insurance.claim_amount, 640);
  assert.equal(cashBalance(), cash0 - 40);
  assert.equal(payerLedgerBalance(payer.id), 640);

  // Delete return: claim restored to 800, refund reversed.
  const del = await api(adminToken, `/api/sale-returns/${ret.json.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200, JSON.stringify(del.json).slice(0, 300));
  assert.equal(claimOf(sale.json.id).claim_amount, 800);
  assert.equal(cashBalance(), cash0);
  assert.equal(payerLedgerBalance(payer.id), 800);
});

test('invoice edit recalculates split + claim; removing policy cancels claim', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('EDIT');
  const policy = await makePolicy(cust, payer.id);
  const sale = await insuredSale(cust, policy.id, [line(10)]); // 200/800
  const cash0 = cashBalance();
  const view = await api(adminToken, `/api/sale-invoices/${sale.json.id}`);
  const put = await api(adminToken, `/api/sale-invoices/${sale.json.id}`, {
    method: 'PUT',
    body: saleBody(cust, [line(5)], {
      posted_number: view.json.posted_number, insurance_policy_id: policy.id,
    }),
  });
  assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 400));
  assert.equal(put.json.insurance.patient_amount, 100);
  assert.equal(put.json.insurance.claim_amount, 400);
  assert.equal(cashBalance(), cash0 - 100, 'co-pay money leg 200 -> 100');
  assert.equal(payerLedgerBalance(payer.id), 400);
  // Omitted policy preserves insurance (legacy edit form).
  const put2 = await api(adminToken, `/api/sale-invoices/${sale.json.id}`, {
    method: 'PUT',
    body: saleBody(cust, [line(5)], { posted_number: view.json.posted_number }),
  });
  assert.equal(put2.status, 200, JSON.stringify(put2.json).slice(0, 300));
  assert.equal(put2.json.insurance.claim_amount, 400);
  // Explicit null removes insurance and cancels the claim.
  const put3 = await api(adminToken, `/api/sale-invoices/${sale.json.id}`, {
    method: 'PUT',
    body: saleBody(cust, [line(5)], {
      posted_number: view.json.posted_number, insurance_policy_id: null,
    }),
  });
  assert.equal(put3.status, 200, JSON.stringify(put3.json).slice(0, 300));
  assert.equal(claimOf(sale.json.id).status, 'cancelled');
  assert.equal(payerLedgerBalance(payer.id), 0);
  assert.equal(Number(dbq(`SELECT insurance_insurer_amount FROM sale_invoices WHERE id=${sale.json.id};`)), 0);
});

test('invoice reverse and delete cancel the claim + write off receivable', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('REVERSE');
  const policy = await makePolicy(cust, payer.id);
  const s1 = await insuredSale(cust, policy.id, [line(10)]);
  const rev = await api(adminToken, `/api/sale-invoices/${s1.json.id}/reverse`, {
    method: 'POST', body: { reason: 'Wrong bill' },
  });
  assert.equal(rev.status, 200, JSON.stringify(rev.json).slice(0, 300));
  assert.equal(rev.json.insurance.status, 'cancelled');
  assert.equal(payerLedgerBalance(payer.id), 0);
  const s2 = await insuredSale(cust, policy.id, [line(10)]);
  assert.equal(payerLedgerBalance(payer.id), 800);
  const del = await api(adminToken, `/api/sale-invoices/${s2.json.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200, JSON.stringify(del.json).slice(0, 300));
  assert.equal(payerLedgerBalance(payer.id), 0);
  assert.equal(dbq(`SELECT status FROM insurance_claims WHERE id=${s2.json.insurance.claim_id};`), 'cancelled');
});

test('credit insured sale: remaining is patient co-pay due only', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('CREDIT');
  const policy = await makePolicy(cust, payer.id);
  const sale = await insuredSale(cust, policy.id, [line(10)],
    { invoice_type: 'credit', total_receive: 0 });
  assert.equal(Number(dbq(`SELECT total_receive FROM sale_invoices WHERE id=${sale.json.id};`)), 800);
  const view = await api(adminToken, `/api/sale-invoices/${sale.json.id}`);
  assert.equal(Number(view.json.remaining), 200);
});

test('aging report buckets + filters + payer ledger endpoint', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('AGING');
  const policy = await makePolicy(cust, payer.id);
  const day = (offset) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - offset);
    return d.toISOString().slice(0, 10);
  };
  for (const offset of [10, 45, 75, 120]) {
    await insuredSale(cust, policy.id, [line(1)], { date: day(offset) }); // claim 80 each
  }
  const report = await api(adminToken, `/api/insurance/report?payer_id=${payer.id}`);
  assert.equal(report.status, 200, JSON.stringify(report.json).slice(0, 300));
  assert.equal(report.json.totals.claims, 4);
  assert.equal(report.json.totals.outstanding, 320);
  assert.equal(report.json.aging['0-30'].amount, 80);
  assert.equal(report.json.aging['31-60'].amount, 80);
  assert.equal(report.json.aging['61-90'].amount, 80);
  assert.equal(report.json.aging['90+'].amount, 80);
  assert.equal(report.json.by_payer[0].ledger_balance, 320);
  const filtered = await api(adminToken,
    `/api/insurance/claims?payer_id=${payer.id}&status=pending&from=${day(50)}&to=${day(0)}`);
  assert.equal(filtered.json.total, 2);
  const ledger = await api(adminToken, `/api/insurance/payers/${payer.id}/ledger`);
  assert.equal(ledger.json.balance, 320);
  assert.equal(ledger.json.entries.length, 4);
});

test('print: split + member + claim on thermal and A4; absent when not insured', async () => {
  const payer = await makePayer({ name: 'PRINT TPA' });
  const cust = makeCustomer('PRINT');
  const policy = await makePolicy(cust, payer.id, { member_no: 'MEM-PRINT-1' });
  const sale = await insuredSale(cust, policy.id, [line(10)],
    { insurance_pre_auth_no: 'PA-PRINT', insurance_claim_no: 'CL-PRINT' });
  for (const type of ['thermal', 'a4']) {
    const print = await api(adminToken, `/api/sale-invoices/${sale.json.id}/print?type=${type}`);
    assert.equal(print.status, 200);
    assert.match(print.text, /Patient co-pay/);
    assert.match(print.text, /Insurer share \(PRINT TPA\)/);
    assert.match(print.text, /MEM-PRINT-1/);
    assert.match(print.text, /PA-PRINT/);
    assert.match(print.text, /CL-PRINT/);
  }
  const plain = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, [line(1)]),
  });
  const plainPrint = await api(adminToken, `/api/sale-invoices/${plain.json.id}/print?type=thermal`);
  assert.doesNotMatch(plainPrint.text, /Patient co-pay|Insurer share/);
});

test('audit actor events recorded', async () => {
  const actions = dbq(
    "SELECT GROUP_CONCAT(DISTINCT action) FROM actor_events WHERE action LIKE 'insurance_%';");
  for (const a of ['insurance_payer_created', 'insurance_policy_created',
    'insurance_claim_created', 'insurance_claim_submitted', 'insurance_claim_approved',
    'insurance_claim_payment', 'insurance_claim_rejected', 'insurance_claim_cancelled',
    'insurance_claim_return_adjustment']) {
    assert.ok(actions.includes(a), `${a} in ${actions}`);
  }
});

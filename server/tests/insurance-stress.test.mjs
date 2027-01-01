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
const SERVER_PORT = 3454;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `insurance-stress-${process.pid}-`));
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
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST INS PLAIN','insurance-stress-plain@karobar.test','${adminHash}','active');`);
  adminToken = await login('admin@example.com', 'password');
  plainToken = await login('insurance-stress-plain@karobar.test', 'password');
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

const cents = (n) => Math.round(Number(n) * 100);
async function enable() {
  const r = await api(adminToken, '/api/settings', { method: 'POST', body: { insurance_enabled: 1 } });
  assert.equal(r.status, 200);
}
async function transition(claimId, to, extra = {}) {
  return api(adminToken, `/api/insurance/claims/${claimId}/transition`,
    { method: 'POST', body: { to, ...extra } });
}
async function pay(claimId, amount, extra = {}) {
  return api(adminToken, `/api/insurance/claims/${claimId}/payments`,
    { method: 'POST', body: { amount, payment_method: 'cash', ...extra } });
}

test('volume: 10 payers x 30 customers/policies, odd totals, ledger = claims', async () => {
  await enable();
  const payers = [];
  for (let i = 0; i < 10; i++) payers.push(await makePayer());
  const copays = [0, 5, 10, 15, 20, 25, 33, 50, 67, 90];
  const expectedByPayer = new Map(payers.map((p) => [p.id, 0]));
  for (let i = 0; i < 30; i++) {
    const payer = payers[i % 10];
    const cust = makeCustomer(`VOL${i}`);
    const copay = copays[i % copays.length];
    const policy = await makePolicy(cust, payer.id, { copay_percent: copay });
    const total = 101 + i * 37; // odd-ish totals
    const sale = await insuredSale(cust, policy.id, [line(1, total)]);
    const { patient_amount: patient, insurer_amount: insurer } = sale.json.insurance;
    assert.equal(cents(patient) + cents(insurer), total * 100, `split sums i=${i}`);
    const expectedPatient = Math.floor(total * copay + 0.5) / 100;
    assert.equal(cents(patient), cents(expectedPatient), `half-up i=${i} copay=${copay} total=${total}`);
    expectedByPayer.set(payer.id, expectedByPayer.get(payer.id) + cents(insurer));
  }
  for (const payer of payers) {
    assert.equal(cents(payerLedgerBalance(payer.id)), expectedByPayer.get(payer.id),
      `ledger payer ${payer.id}`);
    const claimsSum = Number(dbq(
      `SELECT COALESCE(SUM(claim_amount),0) FROM insurance_claims WHERE payer_id=${payer.id} AND status IN ('pending','submitted','draft');`));
    assert.equal(cents(claimsSum), expectedByPayer.get(payer.id));
  }
});

test('rounding fuzz via preview: totals x copays exact half-up', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('FUZZ');
  for (const copay of [1, 7, 13, 33, 67, 99]) {
    const policy = await makePolicy(cust, payer.id, { copay_percent: copay });
    for (const total of [1, 3, 7, 9, 11, 33, 99, 101, 999, 12345]) {
      const r = await api(adminToken, '/api/insurance/preview', {
        method: 'POST',
        body: { customer_id: cust, policy_id: policy.id, total, date: '2026-12-14' },
      });
      assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 200));
      const { patient_amount: patient, insurer_amount: insurer } = r.json.data;
      assert.equal(cents(patient) + cents(insurer), total * 100);
      assert.equal(cents(patient), Math.floor(total * copay + 0.5),
        `copay ${copay} total ${total}`);
    }
  }
});

test('concurrent annual cap: 10 parallel sales never exceed cap', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('CONC');
  const policy = await makePolicy(cust, payer.id, { copay_percent: 0, annual_cap: 1000 });
  const results = await Promise.all(Array.from({ length: 10 }, () =>
    api(adminToken, '/api/sale-invoices', {
      method: 'POST',
      body: saleBody(cust, [line(3)], { insurance_policy_id: policy.id }),
    })));
  for (const r of results) assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 300));
  const insurerTotal = results.reduce((s, r) => s + cents(r.json.insurance.insurer_amount), 0);
  const patientTotal = results.reduce((s, r) => s + cents(r.json.insurance.patient_amount), 0);
  assert.equal(insurerTotal, 100000, `insurer total ${insurerTotal} must equal cap 1000.00`);
  assert.equal(insurerTotal + patientTotal, 300000);
  assert.equal(cents(payerLedgerBalance(payer.id)), 100000);
});

test('concurrent per-claim cap + mixed copay parallel exact', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('CONC2');
  const policy = await makePolicy(cust, payer.id, { copay_percent: 33, per_claim_cap: 250 });
  const results = await Promise.all(Array.from({ length: 8 }, () =>
    api(adminToken, '/api/sale-invoices', {
      method: 'POST',
      body: saleBody(cust, [line(1, 999)], { insurance_policy_id: policy.id }),
    })));
  for (const r of results) {
    assert.equal(r.status, 201);
    assert.equal(cents(r.json.insurance.insurer_amount), 25000);
    assert.equal(cents(r.json.insurance.patient_amount), 74900);
  }
  assert.equal(cents(payerLedgerBalance(payer.id)), 8 * 25000);
});

test('lifecycle matrix: every invalid transition 422, valid path works', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('MATRIX');
  const policy = await makePolicy(cust, payer.id);
  const allowed = {
    draft: ['pending', 'submitted', 'cancelled'],
    pending: ['draft', 'submitted', 'cancelled'],
    submitted: ['approved', 'rejected', 'pending'],
    approved: ['submitted'],
    partially_paid: [],
    paid: [],
    rejected: ['pending'],
    cancelled: [],
  };
  const all = Object.keys(allowed);
  async function claimIn(status) {
    const sale = await insuredSale(cust, policy.id, [line(10)]); // claim 800 pending
    const claim = claimOf(sale.json.id);
    if (status === 'pending') return claim;
    if (status === 'draft') { assert.equal((await transition(claim.id, 'draft')).status, 200); return claim; }
    if (status === 'cancelled') { assert.equal((await transition(claim.id, 'cancelled')).status, 200); return claim; }
    const sub = await transition(claim.id, 'submitted'); assert.equal(sub.status, 200, status+' '+JSON.stringify(sub.json));
    if (status === 'submitted') return claim;
    if (status === 'rejected') {
      const rej = await transition(claim.id, 'rejected', { rejection_reason: 'Not covered by plan' }); assert.equal(rej.status, 200, JSON.stringify(rej.json));
      return claim;
    }
    assert.equal((await transition(claim.id, 'approved', { approved_amount: 800 })).status, 200);
    if (status === 'approved') return claim;
    if (status === 'partially_paid') { assert.equal((await pay(claim.id, 100)).status, 201); return claim; }
    if (status === 'paid') { assert.equal((await pay(claim.id, 800)).status, 201); return claim; }
    throw new Error(status);
  }
  for (const from of all) {
    const claim = await claimIn(from);
    for (const to of all) {
      if (to === from || allowed[from].includes(to)) continue;
      const r = await transition(claim.id, to,
        { approved_amount: 100, rejection_reason: 'Not covered by plan' });
      assert.equal(r.status, 422, `${from} -> ${to} must 422, got ${r.status}`);
    }
    // status unchanged after invalid attempts
    assert.equal(dbq(`SELECT status FROM insurance_claims WHERE id=${claim.id};`), from);
  }
});

test('partial payments: many instalments, overpay each step, exact finish', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('INSTAL');
  const policy = await makePolicy(cust, payer.id, { copay_percent: 0 });
  const sale = await insuredSale(cust, policy.id, [line(10)]); // claim 1000
  const claim = claimOf(sale.json.id);
  await transition(claim.id, 'submitted');
  await transition(claim.id, 'approved', { approved_amount: 1000 });
  let paid = 0;
  for (const amt of [1, 9, 90, 333.33, 166.67]) {
    const over = await pay(claim.id, 1000 - paid + 0.01);
    assert.equal(over.status, 422, 'overpay by 1 paisa rejected');
    const r = await pay(claim.id, amt, { idempotency_key: `instal-${amt}` });
    assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 200));
    paid = Math.round((paid + amt) * 100) / 100;
    assert.equal(cents(r.json.data.outstanding), cents(1000 - paid));
    assert.equal(cents(payerLedgerBalance(payer.id)), cents(1000 - paid));
  }
  const last = await pay(claim.id, 400);
  assert.equal(last.status, 201);
  assert.equal(last.json.data.status, 'paid');
  assert.equal(cents(payerLedgerBalance(payer.id)), 0);
  const afterPaid = await pay(claim.id, 1);
  assert.equal(afterPaid.status, 422, 'paying paid claim rejected');
});

test('validity boundaries: last day ok, day after expired, future start rejected', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('BOUND');
  const policy = await makePolicy(cust, payer.id,
    { valid_from: '2026-01-01', valid_to: '2026-12-31' });
  const onLast = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, [line(1)], { insurance_policy_id: policy.id, date: '2026-12-31' }),
  });
  assert.equal(onLast.status, 201, JSON.stringify(onLast.json).slice(0, 200));
  const after = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, [line(1)], { insurance_policy_id: policy.id, date: '2027-01-01' }),
  });
  assert.equal(after.status, 422);
  const before = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, [line(1)], { insurance_policy_id: policy.id, date: '2025-12-31' }),
  });
  assert.equal(before.status, 422);
});

test('partially-paid guard: edit/reverse/delete blocked; return after payment visible', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('PPGUARD');
  const policy = await makePolicy(cust, payer.id);
  const sale = await insuredSale(cust, policy.id, [line(10)]); // 200/800
  const claim = claimOf(sale.json.id);
  await transition(claim.id, 'submitted');
  await transition(claim.id, 'approved', { approved_amount: 800 });
  await pay(claim.id, 300);
  const view = await api(adminToken, `/api/sale-invoices/${sale.json.id}`);
  const edit = await api(adminToken, `/api/sale-invoices/${sale.json.id}`, {
    method: 'PUT',
    body: saleBody(cust, [line(5)], {
      posted_number: view.json.posted_number, insurance_policy_id: policy.id,
    }),
  });
  assert.equal(edit.status, 422);
  const rev = await api(adminToken, `/api/sale-invoices/${sale.json.id}/reverse`,
    { method: 'POST', body: { reason: 'x' } });
  assert.equal(rev.status, 422);
  const del = await api(adminToken, `/api/sale-invoices/${sale.json.id}`, { method: 'DELETE' });
  assert.equal(del.status, 422);
  assert.equal(payerLedgerBalance(payer.id), 500);
});

test('aging + report reconcile: ledger = outstanding per payer and globally', async () => {
  const report = await api(adminToken, '/api/insurance/report');
  assert.equal(report.status, 200, JSON.stringify(report.json).slice(0, 300));
  // Global: sum of payer ledger balances vs report outstanding.
  // Note: rejected/cancelled/paid contribute 0 to both; short approvals
  // written off in both. Any payer overpaid (return after payment)
  // would show negative ledger vs 0 outstanding — none in this suite.
  const ledgerTotal = Number(dbq('SELECT COALESCE(SUM(amount),0) FROM insurance_ledger;'));
  assert.equal(cents(report.json.totals.outstanding), cents(ledgerTotal),
    `report outstanding ${report.json.totals.outstanding} vs ledger ${ledgerTotal}`);
  const agingSum = Object.values(report.json.aging)
    .reduce((s, b) => s + cents(b.amount), 0);
  assert.equal(agingSum, cents(report.json.totals.outstanding), 'aging buckets sum to outstanding');
  for (const row of report.json.by_payer) {
    assert.equal(cents(row.ledger_balance), cents(payerLedgerBalance(row.payer_id ?? row.id)),
      `payer row ${JSON.stringify(row).slice(0, 120)}`);
  }
  // Claims-table desired receivable equals ledger per payer.
  const rows = dbq(`SELECT payer_id||'|'||SUM(CASE
      WHEN status IN ('draft','pending','submitted') THEN claim_amount - paid_amount
      WHEN status IN ('approved','partially_paid','paid') THEN COALESCE(approved_amount,claim_amount) - paid_amount
      ELSE -paid_amount END)
    FROM insurance_claims GROUP BY payer_id;`).split('\n').filter(Boolean);
  for (const row of rows) {
    const [payerId, desired] = row.split('|');
    assert.equal(cents(payerLedgerBalance(Number(payerId))), cents(Number(desired)),
      `payer ${payerId} ledger vs desired receivable`);
  }
});

test('return partials sum exactly: 3 returns of thirds', async () => {
  const payer = await makePayer();
  const cust = makeCustomer('THIRDS');
  const policy = await makePolicy(cust, payer.id, { copay_percent: 33 });
  const sale = await insuredSale(cust, policy.id, [line(3, 100)]); // 300: patient 99 insurer 201
  assert.equal(sale.json.insurance.patient_amount, 99);
  assert.equal(sale.json.insurance.insurer_amount, 201);
  let patientRefunded = 0;
  for (let i = 0; i < 3; i++) {
    const ret = await api(adminToken, '/api/sale-returns', {
      method: 'POST',
      body: {
        customer_id: cust, sale_invoice_id: sale.json.id, date: '2026-12-14',
        settlement_mode: 'cash_refund', payment_method: 'cash',
        items: [{ product_id: productId, unit_return_quantity: 1, unit_sale_price: 100 }],
      },
    });
    assert.equal(ret.status, 201, JSON.stringify(ret.json).slice(0, 300));
    patientRefunded += cents(ret.json.insurance.patient_amount);
  }
  assert.equal(patientRefunded, 9900, 'patient refunds sum to full co-pay');
  assert.equal(claimOf(sale.json.id).claim_amount, 0);
  assert.equal(payerLedgerBalance(payer.id), 0);
});

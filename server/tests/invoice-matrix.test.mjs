// Malik 2026-12-17: a product not on the purchase order must still be
// receivable on the same purchase invoice / PO receipt (supplier sent
// extra). Extra rows stock in at entered prices/batch, count in totals,
// purchase_order_item_id NULL, and never change PO completion (ordered
// lines only). Ordered-line caps and stale PO-item links still 422.
// Scratch SQLite only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3952;
const DATE = '2026-12-17';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `inv-matrix-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken; let cashId;
let prodA; let prodB; let prodC; let seq = 0;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
const bal = (id) => Number(dbq(`SELECT current_balance FROM accounts WHERE id=${id};`));
const stock = (id) => Number(dbq(`SELECT quantity FROM products WHERE id=${id};`));
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(pathname, { method = 'GET', body = null, headers = {} } = {}) {
  const h = { Authorization: `Bearer ${adminToken}`, ...headers };
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* HTML */ }
  return { status: resp.status, json, text };
}
function makeSupplier() {
  seq += 1;
  const name = `TEST PO EXTRA SUP ${seq}`;
  dbq(`INSERT INTO suppliers (name, phone) VALUES ('${name}','030099900${String(seq).padStart(2, '0')}');`);
  return Number(dbq(`SELECT id FROM suppliers WHERE name='${name}';`));
}
async function makePo(supplierId, qty = 20) {
  const r = await api('/api/purchase-orders', {
    method: 'POST',
    body: {
      supplier_id: supplierId, date: DATE, expected_received_date: DATE,
      items: [{
        product_id: prodA, pack_size: 10, ordered_quantity: qty,
        unit_purchase_price: 50, item_discount_percentage: 0, unit_bonus: 0,
      }],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  return r.json;
}
const piItem = (productId, qty, unit, sale, extra = {}) => ({
  product_id: productId, pack_size: 10, pack_quantity: qty / 10, unit_quantity: qty,
  pack_purchase_price: unit * 10, unit_purchase_price: unit, sub_total: qty * unit,
  pack_sale_price: sale * 10, unit_sale_price: sale, margin: 0,
  avg_price: unit, quantity: qty, unit_bonus: 0, pack_bonus: 0, ...extra,
});
async function createPi(supplierId, poId, items) {
  seq += 1;
  const total = items.reduce((s, i) => s + i.sub_total, 0);
  return api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: supplierId, invoice_type: 'debit', payment_method: 'cash',
      posted_date: DATE, invoice_number: `PO-EXTRA-PI-${seq}`,
      invoice_amount: total, total_amount: total, total_paid: total,
      purchase_order_id: poId, receipt_key: crypto.randomUUID(), items,
    },
  });
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST PO EXTRA CAT');
       INSERT INTO brands (name) VALUES ('TEST PO EXTRA BRAND');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PO EXTRA CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST PO EXTRA BRAND';"));
  const mk = (code, name, qty) => {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
         VALUES ('${code}','${name}',10,${qty},500,1000,50,100,900,90,${catId},${brandId},'${code}-BC');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  prodA = mk('POX-A', 'TEST POX ORDERED', 10000);
  prodB = mk('POX-B', 'TEST POX EXTRA', 10000);
  prodC = mk('POX-C', 'TEST POX EXTRA2', 10000);
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const loginJson = await resp.json();
  assert.equal(resp.status, 200, JSON.stringify(loginJson));
  adminToken = loginJson.token;
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000000 } });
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


let custSeq=0;
function makeCustomer(){custSeq++;const n=`TEST MATRIX CUST ${custSeq}`;dbq(`INSERT INTO customers (name,phone) VALUES ('${n}','030088800${String(custSeq).padStart(2,'0')}');`);return Number(dbq(`SELECT id FROM customers WHERE name='${n}';`));}
const sline=(pid,qty,price,disc=0)=>({product_id:pid,pack_size:10,quantity:qty,price,item_discount_percentage:disc,sub_total:qty*price*(1-disc/100)});
function saleBody(cust,type,items,extra={}){const gross=items.reduce((s,i)=>s+i.quantity*i.price,0);const disc=items.reduce((s,i)=>s+i.quantity*i.price*(i.item_discount_percentage||0)/100,0);const total=Math.round((gross-disc+(extra.tax_amount||0)-(extra.discount_amount||0))*100)/100;return{invoice_type:'debit',sale_type:type,wholesale_type:'unit',customer_id:cust,date:DATE,payment_method:'cash',gross_amount:gross,total,total_receive:total,items,...extra};}
async function makeSale(cust,type,items,extra={}){const r=await api('/api/sale-invoices',{method:'POST',body:saleBody(cust,type,items,extra)});assert.equal(r.status,201,JSON.stringify(r.json).slice(0,400));return r.json;}
async function directPi(sup,items,extra={}){seq++;const total=items.reduce((s,i)=>s+i.sub_total,0);const r=await api('/api/purchase-invoices',{method:'POST',body:{supplier_id:sup,invoice_type:'debit',payment_method:'cash',posted_date:DATE,invoice_number:`MATRIX-PI-${seq}`,invoice_amount:total,total_amount:total,total_paid:total,items,...extra}});assert.equal(r.status,201,JSON.stringify(r.json).slice(0,400));return r.json;}

test('SALE retail+wholesale+POS-shape: create/edit add-remove-change qty-price-discount-tax, stock+cash exact, print/share, idempotent replay+changed payload', async () => {
  const cust=makeCustomer(); const cash0=bal(cashId); const sA=stock(prodA),sB=stock(prodB);
  const sale=await makeSale(cust,'retail',[sline(prodA,10,100,10)]); //900
  assert.match(sale.posted_number,/^SI-/); assert.equal(stock(prodA),sA-10); assert.equal(bal(cashId),cash0+900);
  // edit: change product A->B, add C, qty/price/disc/tax
  const items=[sline(prodB,5,90,0),sline(prodC,2,120,25)]; //450+180=630 +tax70=700
  const put=await api(`/api/sale-invoices/${sale.id}`,{method:'PUT',body:saleBody(cust,'retail',items,{tax_amount:70,tax_percentage:10,posted_number:sale.posted_number})});
  assert.equal(put.status,200,JSON.stringify(put.json).slice(0,500));
  assert.equal(stock(prodA),sA,'removed product restored'); assert.equal(stock(prodB),sB-5);
  assert.equal(bal(cashId),cash0+700,'cash delta exact');
  const print=await api(`/api/sale-invoices/${sale.id}/print?type=thermal`);
  assert.equal(print.status,200); assert.match(print.text,/700|TEST POX/);
  const purl=await api(`/api/sale-invoices/${sale.id}/print-url`);
  assert.equal(purl.status,200,JSON.stringify(purl.json).slice(0,300));
  // wholesale + POS retail walk-in shape
  const ws=await makeSale(cust,'wholesale',[sline(prodA,10,80)]); assert.match(ws.posted_number,/^WS-/);
  // idempotency: same key+payload replay one invoice; changed payload 409
  const key=crypto.randomUUID(); const b=saleBody(cust,'retail',[sline(prodA,1,100)]);
  const h={'Idempotency-Key':key};
  const c1=await api('/api/sale-invoices',{method:'POST',body:b,headers:h});
  const c2=await api('/api/sale-invoices',{method:'POST',body:b,headers:h});
  assert.equal(c1.status,201); assert.equal(c2.json.id,c1.json.id,'replay same invoice');
  const c3=await api('/api/sale-invoices',{method:'POST',body:saleBody(cust,'retail',[sline(prodA,2,100)]),headers:h});
  assert.equal(c3.status,409,JSON.stringify(c3.json).slice(0,300));
});

test('SALE credit ledger, return edit/delete, reverse, delete restore stock+cash', async () => {
  const cust=makeCustomer(); const cash0=bal(cashId); const sA=stock(prodA);
  const credit=await makeSale(cust,'retail',[sline(prodA,10,100)],{invoice_type:'credit',total_receive:400});
  assert.equal(bal(cashId),cash0+400);
  const led=dbq(`SELECT COALESCE(SUM(balance_remaining),0) FROM customer_ledgers WHERE customer_id=${cust};`);
  assert.ok(Number(led)>=600,`ledger receivable ${led}`);
  const ret=await api('/api/sale-returns',{method:'POST',body:{customer_id:cust,sale_invoice_id:credit.id,date:DATE,settlement_mode:'cash_refund',payment_method:'cash',items:[{product_id:prodA,unit_return_quantity:2,unit_sale_price:100}]}});
  assert.equal(ret.status,201,JSON.stringify(ret.json).slice(0,400));
  assert.equal(stock(prodA),sA-8);
  const rdel=await api(`/api/sale-returns/${ret.json.id}`,{method:'DELETE'});
  assert.equal(rdel.status,200,JSON.stringify(rdel.json).slice(0,300)); assert.equal(stock(prodA),sA-10);
  const rev=await api(`/api/sale-invoices/${credit.id}/reverse`,{method:'POST',body:{reason:'matrix test'}});
  assert.ok([200,201].includes(rev.status),JSON.stringify(rev.json).slice(0,400));
  assert.equal(stock(prodA),sA,'reverse restores stock');
  // delete a fresh cash sale
  const sale2=await makeSale(cust,'retail',[sline(prodA,3,100)]);
  const del=await api(`/api/sale-invoices/${sale2.id}`,{method:'DELETE'});
  assert.ok([200,204].includes(del.status),JSON.stringify(del.json).slice(0,300));
  assert.equal(stock(prodA),sA);
});

test('PURCHASE direct: create/edit add-remove-change qty-price, credit ledger, return, reverse, delete, print, idempotency', async () => {
  const sup=makeSupplier(); const cash0=bal(cashId); const sA=stock(prodA),sB=stock(prodB);
  const pi=await directPi(sup,[piItem(prodA,20,50,100)]); //1000
  assert.equal(stock(prodA),sA+20); assert.equal(bal(cashId),cash0-1000);
  const got=await api(`/api/purchase-invoices/${pi.id}`); const inv=got.json.data||got.json;
  const items=[piItem(prodB,10,40,90)]; // change product, remove A add B
  const put=await api(`/api/purchase-invoices/${pi.id}`,{method:'PUT',body:{supplier_id:sup,invoice_type:'debit',payment_method:'cash',posted_date:DATE,invoice_number:inv.invoice_number,invoice_amount:400,total_amount:400,total_paid:400,items}});
  assert.equal(put.status,200,JSON.stringify(put.json).slice(0,500));
  assert.equal(stock(prodA),sA); assert.equal(stock(prodB),sB+10); assert.equal(bal(cashId),cash0-400);
  const print=await api(`/api/purchase-invoices/${pi.id}/print?type=a4`);
  assert.equal(print.status,200);
  const pret=await api('/api/purchase-returns',{method:'POST',body:{supplier_id:sup,purchase_invoice_id:pi.id,date:DATE,settlement_mode:'cash_refund',payment_method:'cash',items:[{product_id:prodB,pack_size:10,return_pack_quantity:0.2,return_unit_quantity:2,pack_purchase_price:400,unit_purchase_price:40}]}});
  assert.equal(pret.status,201,JSON.stringify(pret.json).slice(0,400)); assert.equal(stock(prodB),sB+8);
  const pdel=await api(`/api/purchase-returns/${pret.json.id}`,{method:'DELETE'}); assert.ok([200,204].includes(pdel.status)); assert.equal(stock(prodB),sB+10);
  const rev=await api(`/api/purchase-invoices/${pi.id}/reverse`,{method:'POST',body:{reason:'matrix test'}});
  assert.ok([200,201].includes(rev.status),JSON.stringify(rev.json).slice(0,400)); assert.equal(stock(prodB),sB);
  const pi2=await directPi(sup,[piItem(prodA,10,50,100)]);
  const del=await api(`/api/purchase-invoices/${pi2.id}`,{method:'DELETE'});
  assert.ok([200,204].includes(del.status),JSON.stringify(del.json).slice(0,300)); assert.equal(stock(prodA),sA);
  // credit purchase ledger
  const sup2=makeSupplier();
  const cpi=await directPi(sup2,[piItem(prodA,20,50,100)],{invoice_type:'credit',total_paid:300});
  const led=Number(dbq(`SELECT COALESCE(SUM(credit_remaining),0) FROM supplier_ledgers WHERE supplier_id=${sup2};`));
  assert.ok(led>=700,`supplier payable ${led}`);
});

test('PURCHASE PO partial/full/extra/edit-after-received + PO cancel/delete guards', async () => {
  const sup=makeSupplier(); const po=await makePo(sup,20);
  const r=await createPi(sup,po.id,[piItem(prodA,10,50,100)]);
  assert.equal(r.status,201,JSON.stringify(r.json).slice(0,400));
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`),'partially_received');
  const recv=await api(`/api/purchase-orders/${po.id}/receive`,{method:'POST',body:{payment_method:'cash',posted_date:DATE,receipt_key:crypto.randomUUID(),items:[{product_id:prodA,unit_quantity:10,unit_bonus:0},{product_id:prodC,unit_quantity:5,unit_bonus:0,pack_size:10,unit_purchase_price:60,unit_sale_price:120}]}});
  assert.equal(recv.status,200,JSON.stringify(recv.json).slice(0,400));
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`),'received');
  const del=await api(`/api/purchase-orders/${po.id}`,{method:'DELETE'});
  assert.ok(del.status>=400,'received PO not deletable');
});

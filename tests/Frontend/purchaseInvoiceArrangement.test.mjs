import test from 'node:test';
import assert from 'node:assert/strict';
import { arrangePurchaseInvoiceRows, purchaseInvoiceArrangements } from '../../resources/js/utils/purchaseInvoiceArrangement.js';

test('brand grouping preserves source indices and editable item references', () => {
 const items = [{product_id: 1, pack_quantity: 4, sub_total: 40}, {product_id: 2, pack_quantity: 3, sub_total: 30}, {product_id: ''}];
 const products = [{id: 1, name: 'Item 10', brand: {id: 2, name: 'Zeta'}}, {id: 2, name: 'Item 2', brand: {id: 1, name: 'Alpha'}}];
 const rows = arrangePurchaseInvoiceRows(items, products, 'brand_asc');
 assert.deepEqual(rows.map(row => row.index), [1,0,2]);
 assert.deepEqual(rows.map(row => row.brand_name), ['Alpha','Zeta','']);
 assert.equal(rows[0].item, items[1]);
 assert.equal(rows[1].item, items[0]);
 assert.deepEqual(arrangePurchaseInvoiceRows(items, products, 'original').map(row => row.index), [0,1,2]);
 for (const option of purchaseInvoiceArrangements) {
   const sorted = arrangePurchaseInvoiceRows(items, products, option.id);
   assert.equal(sorted.reduce((sum,row)=>sum+Number(row.item.sub_total || 0),0),70);
   assert.equal(sorted.reduce((sum,row)=>sum+Number(row.item.pack_quantity || 0),0),7);
 }
});
test('natural codes, missing brands and row-level product fallback work', () => {
 const items = [{product_id:1,product:{name:'One',product_code:'P10'}},{product_id:2,product:{name:'Two',product_code:'P2',brand:{name:'Alpha'}}}];
 assert.deepEqual(arrangePurchaseInvoiceRows(items, [], 'code_asc').map(row=>row.index),[1,0]);
 assert.deepEqual(arrangePurchaseInvoiceRows(items, [], 'brand_asc').map(row=>row.index),[1,0]);
});

test('PO-receive prefilled rows group by their real brand, not No Brand', () => {
 // Shape returned by POST /purchase-orders/:id/receive (draft): brand
 // name on the line and nested on product. Before the fix the draft
 // embedded the raw product row (brand_id only) and every line grouped
 // under "No Brand".
 const items = [
  {product_id: 1, brand_id: 10, brand_name: 'Zeta', product: {id: 1, name: 'One', brand_id: 10, brand_name: 'Zeta', brand: {id: 10, name: 'Zeta'}}},
  {product_id: 2, brand_id: 20, brand_name: 'Alpha', product: {id: 2, name: 'Two', brand_id: 20, brand_name: 'Alpha', brand: {id: 20, name: 'Alpha'}}},
  {product_id: 3, brand_id: 10, brand_name: 'Zeta', product: {id: 3, name: 'Three', brand_id: 10, brand_name: 'Zeta', brand: {id: 10, name: 'Zeta'}}},
  {product_id: 4, brand_id: null, brand_name: null, product: {id: 4, name: 'Four', brand_id: null, brand: null}},
 ];
 const rows = arrangePurchaseInvoiceRows(items, [], 'brand_asc');
 assert.deepEqual(rows.map(r => r.brand_name), ['Alpha', 'Zeta', 'Zeta', '']);
 assert.deepEqual(rows.map(r => r.index), [1, 0, 2, 3]);
 // Even if a partial cached catalog row (brand_id, no name) shadows the
 // embedded product, the line-level brand_name still wins.
 const partialCache = items.map(i => ({id: i.product_id, name: i.product.name, brand_id: i.brand_id}));
 assert.deepEqual(arrangePurchaseInvoiceRows(items, partialCache, 'brand_asc').map(r => r.brand_name), ['Alpha', 'Zeta', 'Zeta', '']);
});

test('popup-selected products remain sortable outside the current search results', () => {
 const items = [
  {product_id: 9, product: {id:9,name:'Zinc',brand:{id:3,name:'Zeta'},product_code:'P10'}},
  {product_id: 2, product: {id:2,name:'Alpha',brand:{id:1,name:'Alpha'},product_code:'P2'}},
  {product_id: 5, product: {id:5,name:'Beta',brand:{id:2,name:'Beta'},product_code:'P5'}},
 ];
 const partial = [{id:'9', name:'Zinc'}];
 assert.deepEqual(arrangePurchaseInvoiceRows(items,partial,'brand_asc').map(r=>r.index),[1,2,0]);
 assert.deepEqual(arrangePurchaseInvoiceRows(items,partial,'brand_desc').map(r=>r.index),[0,2,1]);
 assert.deepEqual(arrangePurchaseInvoiceRows(items,partial,'name_asc').map(r=>r.index),[1,2,0]);
 assert.deepEqual(arrangePurchaseInvoiceRows(items,{data:partial},'code_asc').map(r=>r.index),[1,2,0]);
 assert.deepEqual(arrangePurchaseInvoiceRows(items,partial,'original').map(r=>r.index),[0,1,2]);
 assert.equal(arrangePurchaseInvoiceRows(items,partial,'brand_asc')[2].brand_name,'Zeta');
});

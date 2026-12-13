// Template builder (2026-12-13): sections/blocks order, dimensions,
// granular options — schema strict, backward compatible, renderer honours.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { normalizeTemplateDef, parseCustomTemplates } = require('../src/services/printTemplates.js');
const { resolvePrintGeometry } = require('../src/services/printGeometry.js');
const { renderInvoiceHtml } = require('../src/routes/printPreviews.js');
import { sanitizeTemplateOptions, moveSection, defaultSections, PAPER_PRESETS }
  from '../../resources/js/utils/printTemplates.js';

const doc = { title:'SALE INVOICE', docNo:'SI-1', date:'2026-12-13', partyLabel:'Customer',
  partyName:'Usman', partyPhone:'03', partyAddress:'Lahore', modeLabel:'Mode', modeValue:'Cash',
  gross:100, itemDiscount:0, billDiscount:0, tax:0, total:100, received:100,
  paidLabel:'Received', balanceLabel:'Remaining', totalDueLabel:'Due', totalDue:50,
  remarks:'', staffLabel:'Cashier', staffName:'Ali',
  items:[{name:'Panadol',code:'SKU1',qty:1,price:100,sub:100,batch:'B1',expiry:'01/2028',dosage:'1+0+1'}] };
const setting = (def) => ({ store_name:'City Pharmacy', address:'Main', phone_number:'0343',
  currency_symbol:'Rs.', printer_type:'thermal',
  print_custom_templates_json: JSON.stringify([def]) });

test('schema: sections/blocks/dimensions round-trip, defaults backward compatible', () => {
  const old = normalizeTemplateDef({ name:'Old', base:'detailed', options:{ detailLevel:'basic' } });
  assert.equal(old.options.showDosage, false); // pre-builder dosage gate preserved
  assert.deepEqual(old.options.sections.map(s=>s.id),
    ['header','customer','meta','items','totals','footer']);
  assert.equal(old.options.dimensions.paperPreset, 'auto');
  const def = normalizeTemplateDef({ name:'Builder', base:'standard', options:{
    alignment:'left', dividerStyle:'dashed', sectionSpacing:'roomy',
    showThankYou:true, thankYouText:'Shukriya', returnPolicy:'No fridge returns',
    sections:[{id:'totals',type:'section'},{id:'promo',type:'text',text:'Sale!',align:'left'},
      {id:'d1',type:'divider'},{id:'items',type:'section'},{id:'header',type:'section'},{id:'footer',type:'section'}],
    dimensions:{paperPreset:'82.5',paperWidthMm:82.5,paperHeightMm:150,contentWidthMm:72,leftOffsetMm:2},
  }});
  assert.equal(def.options.dimensions.paperWidthMm, 82.5);
  assert.equal(parseCustomTemplates(JSON.stringify([def]))[0].options.sections[1].text, 'Sale!');
  // Frontend sanitize mirrors backend exactly for the same def.
  assert.deepEqual(sanitizeTemplateOptions('standard', def.options), def.options);
});

test('schema: invalid sections/dimensions are loud 422s', () => {
  const bad = [
    { sections:[{id:'header',type:'section'}] }, // items removed
    { sections:[{id:'items',type:'section'},{id:'items',type:'section'}] },
    { sections:[{id:'items',type:'section'},{id:'x',type:'script',text:'evil'}] },
    { sections:[{id:'items',type:'section'},{id:'x',type:'text',text:''}] },
    { dimensions:{paperPreset:'999'} },
    { dimensions:{paperWidthMm:20} },
    { dimensions:{paperWidthMm:58,contentWidthMm:70} },
    { dimensions:{paperHeightMm:9999} },
    { alignment:'justify' },
  ];
  for (const options of bad) {
    assert.throws(() => normalizeTemplateDef({ name:'B', base:'standard', options }),
      (e) => e.status === 422, JSON.stringify(options));
  }
});

test('renderer: section order, blocks escaped, footer options honoured', () => {
  const def = normalizeTemplateDef({ name:'B', base:'standard', options:{
    showThankYou:true, thankYouText:'Shukriya', returnPolicy:'No fridge returns', showDue:false,
    sections:[{id:'totals',type:'section'},{id:'promo',type:'text',text:'<b>Sale</b>',align:'left'},
      {id:'items',type:'section'},{id:'header',type:'section'},{id:'footer',type:'section'}],
    dimensions:{paperPreset:'76',paperWidthMm:76,paperHeightMm:0,contentWidthMm:66,leftOffsetMm:0},
  }});
  const html = renderInvoiceHtml({ doc, setting: setting(def), template: def.id, paper:'thermal' });
  assert.ok(html.indexOf('Total') < html.indexOf('Panadol'), 'totals first');
  assert.ok(html.includes('&lt;b&gt;Sale&lt;/b&gt;'), 'text block escaped');
  assert.ok(html.includes('Shukriya') && html.includes('No fridge returns'));
  assert.ok(!html.includes('Remaining'), 'due hidden');
  assert.ok(html.includes('width:66mm'), 'content width from dimensions');
  assert.ok(html.includes('@page{size:76mm auto'), 'paper width from dimensions');
});

test('geometry: presets/custom dimensions, fixed height, auto unchanged', () => {
  assert.deepEqual(PAPER_PRESETS.map(p=>p[0]),
    ['auto','58','72','76','80','82.5','110','a4','custom']);
  const def = normalizeTemplateDef({ name:'G', base:'standard', options:{
    dimensions:{paperPreset:'custom',paperWidthMm:90,paperHeightMm:120,contentWidthMm:80,leftOffsetMm:1} }});
  const g = resolvePrintGeometry(setting(def), { paper:'thermal', template: def.id });
  assert.equal(g.effective.paperWidthMm, 90);
  assert.equal(g.effective.paperHeightMm, 120);
  assert.equal(g.effective.contentWidthMm, 80);
  assert.ok(g.pageCss.includes('90mm 120mm'));
  const auto = resolvePrintGeometry({ printer_type:'thermal' }, { paper:'thermal', template:'standard' });
  assert.equal(auto.effective.paperWidthMm, 80);
  assert.equal(auto.effective.contentWidthMm, 68);
  const roll110 = resolvePrintGeometry({ printer_type:'thermal', print_paper_size_mm:110 },
    { paper:'thermal', template:'standard' });
  assert.equal(roll110.effective.paperWidthMm, 110);
});

test('frontend: moveSection reorders, builder preview wiring present', async () => {
  assert.deepEqual(moveSection(defaultSections(),'footer','header').map(s=>s.id),
    ['footer','header','customer','meta','items','totals']);
  const fs = await import('node:fs');
  const builder = fs.readFileSync(new URL('../../resources/js/components/settings/PrintTemplateBuilder.jsx', import.meta.url),'utf8');
  assert.match(builder, /template_def=/);
  assert.match(builder, /data-testid="template-live-preview"/);
  assert.match(builder, /draggable/);
  assert.match(builder, /Discard unsaved template changes/);
  assert.doesNotMatch(builder, /<MiniPreview/);
});

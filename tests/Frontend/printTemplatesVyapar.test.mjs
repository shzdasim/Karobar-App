// Vyapar-inspired template catalogue (shared contract with backend):
// 8 thermal + 6 A4 built-ins, legacy ids still resolve, new options
// (words/you-saved/bank/signature/previous-balance/payment-status/
// licence/QR, document title, Urdu line, theme colour, copy label,
// feed lines) default per base and sanitize for old customs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  A4_BUILTIN_TEMPLATES,
  ALL_BUILTIN_TEMPLATES,
  BUSINESS_PRINT_FIELDS,
  LEGACY_TEMPLATES,
  TEMPLATE_OPTION_SELECTS,
  THEME_COLORS,
  THERMAL_BUILTIN_TEMPLATES,
  builtinTemplatesForType,
  defaultOptionsForBase,
  defaultTemplateForType,
  isLegacyTemplateId,
  isValidTemplateBase,
  normalizeCustomTemplates,
  sanitizeTemplateOptions,
  templateById,
  templateKindForBase,
} from '../../resources/js/utils/printTemplates.js';

const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('catalogue is exactly the contract: 8 thermal, 6 A4, names included', () => {
  assert.deepEqual(THERMAL_BUILTIN_TEMPLATES.map((t) => [t.id, t.name]), [
    ['classic', 'Classic'], ['compact', 'Compact'], ['advanced', 'Advanced'],
    ['pharmacy-pro', 'Pharmacy Pro'],
    ['professional-pharmacy', 'Professional Pharmacy'],
    ['bold-counter', 'Bold Counter'], ['barcode', 'Barcode'],
    ['minimal-eco', 'Minimal Eco'],
  ]);
  assert.deepEqual(A4_BUILTIN_TEMPLATES.map((t) => [t.id, t.name]), [
    ['fbr-framed', 'FBR Framed'], ['modern-colour', 'Modern Colour'],
    ['pharmacy-a4', 'Pharmacy A4'], ['spreadsheet-dense', 'Spreadsheet Dense'],
    ['letterhead', 'Letterhead'], ['classic-ledger', 'Classic Ledger'],
  ]);
  assert.equal(ALL_BUILTIN_TEMPLATES.length, 14);
  assert.deepEqual(builtinTemplatesForType('a4'), A4_BUILTIN_TEMPLATES);
  assert.deepEqual(builtinTemplatesForType('thermal'), THERMAL_BUILTIN_TEMPLATES);
  assert.equal(defaultTemplateForType('thermal'), 'classic');
  assert.equal(defaultTemplateForType('a4'), 'fbr-framed');
});

test('legacy ids resolve as selected/alias, never crash', () => {
  assert.deepEqual(LEGACY_TEMPLATES.map((t) => t.id),
    ['standard', 'minimal', 'detailed', 'bold']);
  for (const id of ['standard', 'minimal', 'detailed', 'bold']) {
    assert.equal(isLegacyTemplateId(id), true);
    assert.equal(templateById(id).id, id);
    assert.equal(isValidTemplateBase(id), true);
    assert.equal(templateKindForBase(id), 'legacy');
  }
  assert.equal(isLegacyTemplateId('classic'), false);
  assert.equal(templateById('custom:x'), null);
  assert.equal(templateById('nope'), null);
  assert.equal(templateKindForBase('pharmacy-a4'), 'a4');
  assert.equal(templateKindForBase('classic'), 'thermal');
  // Legacy base defaults keep pre-Vyapar behaviour.
  assert.equal(defaultOptionsForBase('bold').density, 'bold');
  assert.equal(defaultOptionsForBase('detailed').detailLevel, 'full');
  assert.equal(defaultOptionsForBase('standard').headerStyle, 'plain');
});

test('new option enums and theme swatches match the contract', () => {
  const enums = Object.fromEntries(
    TEMPLATE_OPTION_SELECTS.map(([k, , vs]) => [k, vs.map(([v]) => v)]));
  assert.deepEqual(enums.themeColor,
    ['black', 'emerald', 'navy', 'maroon', 'teal', 'amber']);
  assert.deepEqual(enums.copyLabel,
    ['none', 'original', 'duplicate', 'triplicate']);
  assert.deepEqual(THEME_COLORS.map((c) => c.id), enums.themeColor);
  for (const c of THEME_COLORS) assert.match(c.hex, /^#[0-9a-f]{6}$/i);
});

test('every base defaults carry all new options with sane types', () => {
  const bools = ['showAmountInWords', 'showYouSaved', 'showBankDetails',
    'showSignature', 'showPreviousBalance', 'showPaymentStatus',
    'showLicence', 'showPaymentQr'];
  for (const t of [...ALL_BUILTIN_TEMPLATES, ...LEGACY_TEMPLATES]) {
    const o = defaultOptionsForBase(t.id);
    for (const k of bools) assert.equal(typeof o[k], 'boolean', `${t.id}.${k}`);
    assert.equal(typeof o.documentTitle, 'string');
    assert.equal(typeof o.urduHeaderLine, 'string');
    assert.ok(THEME_COLORS.some((c) => c.id === o.themeColor), t.id);
    assert.ok(['none', 'original', 'duplicate', 'triplicate'].includes(o.copyLabel), t.id);
    assert.ok(Number.isInteger(o.feedLines) && o.feedLines >= 0 && o.feedLines <= 10, t.id);
  }
  // Spot-check per-base character.
  assert.equal(defaultOptionsForBase('pharmacy-pro').showLicence, true);
  assert.equal(defaultOptionsForBase('professional-pharmacy').showPreviousBalance, true);
  assert.equal(defaultOptionsForBase('minimal-eco').feedLines, 0);
  assert.equal(defaultOptionsForBase('minimal-eco').showYouSaved, false);
  assert.equal(defaultOptionsForBase('bold-counter').density, 'bold');
  assert.equal(defaultOptionsForBase('fbr-framed').copyLabel, 'original');
  assert.equal(defaultOptionsForBase('fbr-framed').showSignature, true);
  assert.equal(defaultOptionsForBase('modern-colour').showPaymentQr, true);
  assert.equal(defaultOptionsForBase('classic-ledger').showPreviousBalance, true);
  assert.equal(defaultOptionsForBase('classic').feedLines, 2);
});

test('sanitize fills old customs and rejects invalid new-option values', () => {
  // Old custom (pre-Vyapar options only) gets every new key defaulted.
  const [old] = normalizeCustomTemplates([{
    id: 'custom:old', name: 'Old', base: 'standard',
    options: { showCode: true, footerNote: 'Thanks' },
  }]);
  assert.equal(old.base, 'standard');
  assert.equal(old.options.showAmountInWords, false);
  assert.equal(old.options.themeColor, 'black');
  assert.equal(old.options.copyLabel, 'none');
  assert.equal(old.options.feedLines, 0); // legacy base preserves pre-Vyapar look
  assert.equal(old.options.documentTitle, '');

  const clean = sanitizeTemplateOptions('pharmacy-a4', {
    showLicence: false, showAmountInWords: 'yes', themeColor: 'PURPLE',
    copyLabel: 'Original', documentTitle: '  Tax Invoice  ',
    urduHeaderLine: '  خوش آمدید  ', feedLines: 99, sparkle: true,
  });
  assert.equal(clean.showLicence, false); // explicit bool wins over base
  assert.equal(clean.showAmountInWords, true); // invalid -> base default
  assert.equal(clean.themeColor, 'teal'); // invalid -> base default
  assert.equal(clean.copyLabel, 'original'); // case-normalised
  assert.equal(clean.documentTitle, 'Tax Invoice');
  assert.equal(clean.urduHeaderLine, 'خوش آمدید');
  assert.equal(clean.feedLines, 10); // clamped
  assert.equal('sparkle' in clean, false);
  assert.equal(sanitizeTemplateOptions('classic', { feedLines: -3 }).feedLines, 0);
  assert.equal(sanitizeTemplateOptions('classic', { feedLines: 'junk' }).feedLines, 2);
  assert.equal(sanitizeTemplateOptions('classic', { feedLines: 3.6 }).feedLines, 4);
  // Overlong texts fall back to base default, like footerNote always did.
  assert.equal(
    sanitizeTemplateOptions('classic', { documentTitle: 'x'.repeat(81) }).documentTitle, '');
});

test('business print identity fields are the contract settings fields', () => {
  assert.deepEqual(BUSINESS_PRINT_FIELDS.map((f) => f.name),
    ['drug_licence_no', 'ntn_no', 'strn_no', 'bank_details', 'payment_qr_text']);
});

test('gallery/builder/printer-setting wire the contract (source checks)', () => {
  const gallery = readSrc('resources/js/components/settings/PrintTemplateGallery.jsx');
  assert.match(gallery, /builtinTemplatesForType\(type\)/);
  assert.match(gallery, /selectedUnlisted/); // legacy selected card
  assert.match(gallery, /SignedPrintPreviewFrame/); // live thumbnails
  assert.match(gallery, /openCreate\(template\.id\)/); // clone from any
  assert.match(gallery, /Set as default/);

  const builder = readSrc('resources/js/components/settings/PrintTemplateBuilder.jsx');
  for (const group of ['Document', 'Totals extras', 'Business', 'Style']) {
    assert.match(builder, new RegExp(`"${group}"`), group);
  }
  for (const key of ['showAmountInWords', 'showYouSaved', 'showBankDetails',
    'showSignature', 'showPreviousBalance', 'showPaymentStatus',
    'showLicence', 'showPaymentQr', 'documentTitle', 'urduHeaderLine',
    'themeColor', 'copyLabel', 'feedLines']) {
    assert.match(builder, new RegExp(key), key);
  }
  assert.match(builder, /THEME_COLORS/); // swatches
  assert.match(builder, /template_def=/); // live preview unchanged

  const printer = readSrc('resources/js/components/settings/PrinterSetting.jsx');
  assert.match(printer, /BUSINESS_PRINT_FIELDS/);
  assert.match(printer, /Business &amp; Print Identity/);
  assert.match(printer, /handleSaveIdentity/);
});

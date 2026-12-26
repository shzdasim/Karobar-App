// Print popup (Malik 2026-12-16): preview first, Enter/Print direct
// silent:true, NO native dialog. Lifecycle: printed closes; cancel returns to
// the preview unresolved; failure banners and retains the preview.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  BUILTIN_TEMPLATES,
  CUSTOM_OPTION_DEFAULTS,
  TEMPLATE_OPTION_SELECTS,
  defaultOptionsForBase,
  isPrintShortcut,
  normalizeCustomTemplates,
  stripAutoPrintScripts,
  templateFromUrl,
  urlWithTemplate,
} from '../../resources/js/utils/printTemplates.js';
import {
  isElectronPrintEnvironment,
  isPrintPopupPrinting,
  normalizeDialogPrintResult,
  openPrintPopup,
  setPrintPopupPrinting,
} from '../../resources/js/utils/printHelper.js';

const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('built-in templates are the eight Vyapar thermal layouts', () => {
  assert.deepEqual(
    BUILTIN_TEMPLATES.map((t) => t.id),
    ['classic', 'compact', 'advanced', 'pharmacy-pro', 'professional-pharmacy',
     'bold-counter', 'barcode', 'minimal-eco']
  );
});

test('custom templates normalize from any API envelope, options defaulted', () => {
  const def = { id: 'custom:city-compact', name: 'City Compact', base: 'compact', options: { showCode: true, footerNote: 'Thanks' } };
  for (const payload of [[def], { templates: [def] }, { data: [def] }]) {
    const [t] = normalizeCustomTemplates(payload);
    assert.equal(t.id, 'custom:city-compact');
    assert.equal(t.custom, true);
    assert.equal(t.base, 'compact');
    assert.equal(t.options.showCode, true);
    assert.equal(t.options.showLogo, CUSTOM_OPTION_DEFAULTS.showLogo);
    assert.equal(t.options.footerNote, 'Thanks');
  }
  assert.deepEqual(normalizeCustomTemplates(null), []);
  assert.equal(normalizeCustomTemplates([{ id: 'custom:x', base: 'nope' }])[0].base, 'classic');
});

test('option enums are the canonical backend values; defaults are backend defaults', () => {
  assert.deepEqual(
    Object.fromEntries(TEMPLATE_OPTION_SELECTS.map(([k, , vs]) => [k, vs.map(([v]) => v)])),
    {
      headerStyle: ['band', 'plain', 'none'],
      detailLevel: ['full', 'basic'],
      fontSize: ['small', 'medium', 'large'],
      density: ['normal', 'bold'],
      alignment: ['left', 'center', 'right'],
      dividerStyle: ['solid', 'dashed', 'dotted', 'none'],
      sectionSpacing: ['compact', 'normal', 'roomy'],
      themeColor: ['black', 'emerald', 'navy', 'maroon', 'teal', 'amber'],
      copyLabel: ['none', 'original', 'duplicate', 'triplicate'],
    });
  assert.deepEqual(CUSTOM_OPTION_DEFAULTS, defaultOptionsForBase('classic'));
  assert.equal(CUSTOM_OPTION_DEFAULTS.headerStyle, 'plain');
  assert.equal(CUSTOM_OPTION_DEFAULTS.detailLevel, 'basic');
  assert.equal(CUSTOM_OPTION_DEFAULTS.fontSize, 'medium');
  assert.equal(CUSTOM_OPTION_DEFAULTS.density, 'normal');
  // Base defaults mirror the backend per base.
  assert.equal(defaultOptionsForBase('bold').headerStyle, 'band');
  assert.equal(defaultOptionsForBase('bold').density, 'bold');
  assert.equal(defaultOptionsForBase('detailed').detailLevel, 'full');
  assert.equal(defaultOptionsForBase('detailed').showCode, true);
  assert.equal(defaultOptionsForBase('barcode').showCode, true);
  assert.equal(defaultOptionsForBase('nope').headerStyle, 'plain'); // falls back to classic
});

test('normalizeCustomTemplates sanitizes invalid enum/bool/footer to base defaults', () => {
  const [t] = normalizeCustomTemplates([{
    id: 'custom:messy', name: 'Messy', base: 'detailed',
    options: {
      headerStyle: 'centered', detailLevel: 'detailed', fontSize: 'normal',
      density: 'compact', showLogo: 'yes', showCode: 1, footerNote: 42,
      sparkle: true,
    },
  }]);
  assert.deepEqual(t.options, defaultOptionsForBase('detailed'));
  assert.equal('sparkle' in t.options, false);
  // Valid values survive; non-object options become base defaults.
  const [ok] = normalizeCustomTemplates([{
    id: 'custom:ok', name: 'Ok', base: 'standard',
    options: { headerStyle: 'none', showLogo: false, footerNote: '  Thanks  ' },
  }]);
  assert.equal(ok.options.headerStyle, 'none');
  assert.equal(ok.options.showLogo, false);
  assert.equal(ok.options.footerNote, 'Thanks');
  const [bare] = normalizeCustomTemplates([
    { id: 'custom:bare', name: 'Bare', base: 'bold', options: 'junk' }]);
  assert.deepEqual(bare.options, defaultOptionsForBase('bold'));
});

test('template param switching preserves signed URL parts', () => {
  const signed = 'http://127.0.0.1:3000/print/invoice/5?type=thermal&template=standard&sig=abc';
  const switched = urlWithTemplate(signed, 'custom:city-compact');
  assert.equal(templateFromUrl(switched), 'custom:city-compact');
  assert.match(switched, /sig=abc/);
  assert.match(switched, /^http:\/\/127\.0\.0\.1:3000\//);
  assert.equal(urlWithTemplate('/print/x?a=1', 'bold'), '/print/x?a=1&template=bold');
});

test('Ctrl/Cmd+P always print-popup; Alt+P only with a document', () => {
  assert.equal(isPrintShortcut({ key: 'p', ctrlKey: true }), true);
  assert.equal(isPrintShortcut({ key: 'P', metaKey: true }), true);
  assert.equal(isPrintShortcut({ key: 'p', altKey: true }, { hasDocument: true }), false); // Alt+P is product search, never print
  assert.equal(isPrintShortcut({ key: 'p', altKey: true }, { hasDocument: false }), false);
  assert.equal(isPrintShortcut({ key: 'p', ctrlKey: true, shiftKey: true }), false);
  assert.equal(isPrintShortcut({ key: 's', ctrlKey: true }), false);
});

test('auto-print scripts are stripped from client-built HTML', () => {
  const html = '<html><body>hi<script>window.onload=function(){window.print()}</script>'
    + '<script>console.log(1)</script></body></html>';
  const out = stripAutoPrintScripts(html);
  assert.doesNotMatch(out, /window\.print/);
  assert.match(out, /console\.log/);
});

test('printHelper opens the popup, never prints directly', () => {
  const src = readSrc('resources/js/utils/printHelper.js');
  assert.match(src, /karobar:open-print-popup/);
  assert.match(src, /export function openPrintPopup/);
  assert.match(src, /printUrlViaIframe[\s\S]*openPrintPopup/);
  assert.match(src, /printHtmlViaIframe[\s\S]*openPrintPopup/);
  assert.match(src, /printSlipUrl/);
  assert.doesNotMatch(src, /silentPrint|contentWindow\?\.print|hidden-print-iframe/);
  // Ctrl+P capture + window.print override route to the popup.
  assert.match(src, /installPrintPopupShortcuts/);
  assert.match(src, /window\.print = \(\) => \{/);
  assert.match(src, /isPrintPopupPrinting\(\)/); // duplicate-print lock
  assert.match(src, /stopPropagation/);
});

test('popup is mounted once at the app root with picker + Print/Cancel', () => {
  const app = readSrc('resources/js/app.jsx');
  assert.match(app, /<PrintPopup \/>/);
  assert.match(app, /installPrintPopupShortcuts\(\)/);
  const popup = readSrc('resources/js/components/PrintPopup.jsx');
  assert.match(popup, /data-testid="print-popup"/);
  assert.match(popup, /builtinTemplatesForType/);
  assert.match(popup, /\/api\/print-templates/);
  assert.match(popup, /width: `\$\{paperMm\}mm`/); // true-width preview
  assert.match(popup, /dialogPrint/);
  assert.match(popup, /afterprint/); // browser fallback auto-close
  assert.match(popup, /e\.key === "Escape"/);
  assert.match(popup, /e\.key === "Enter"/);
  assert.match(popup, />Cancel</);
  assert.match(popup, /"Print"/);
  assert.doesNotMatch(popup, /silentPrint|silent: true/);
});

test('Electron: direct silent:true, no native dialog', () => {
  const main = readSrc('electron/main.cjs');
  assert.doesNotMatch(main, /tab:silentPrint|silent: false|silent = false/);
  assert.match(main, /tab:dialogPrint/);
  assert.equal((main.match(/silent: true/g) || []).length, 2); // thermal + A4
  assert.match(main, /No printer found/);
  assert.match(main, /karobar:open-print-popup/); // window-open -> popup
  assert.match(main, /karobar:print-shortcut/); // menu Ctrl+P -> popup
  assert.match(main, /resolvePrintOptions/); // geometry v2 pageSize kept
  const preload = readSrc('electron/shell/tab-preload.cjs');
  assert.match(preload, /dialogPrint/);
  assert.doesNotMatch(preload, /silentPrint|patchWindowPrint/);
  const shortcuts = readSrc('resources/js/utils/shortcutModifier.js');
  assert.doesNotMatch(shortcuts, /silentPrint/);
});

test('no print entry point bypasses the popup', () => {
  const bypasses = [
    'resources/js/pages/Ledger/CustomerLedgerPage.jsx',
    'resources/js/pages/Ledger/SupplierLedgerPage.jsx',
    'resources/js/pages/Barcodes/Index.jsx',
    'resources/js/components/CashDrawerModal.jsx',
    'resources/js/pages/PrintPreviews.jsx',
    'resources/js/components/settings/PrinterSetting.jsx',
  ];
  for (const f of bypasses) {
    assert.doesNotMatch(readSrc(f), /window\.open\(/, f);
  }
  for (const f of [
    'resources/js/pages/Barcodes/Index.jsx',
    'resources/js/components/CashDrawerModal.jsx',
    'resources/js/components/settings/PharmacyClinicalSetting.jsx',
    'resources/js/components/PharmacyClinicalModals.jsx',
  ]) {
    assert.doesNotMatch(readSrc(f), /window\.print\(\)|auto_print/, f);
  }
  // POS auto-open (repurposed auto-print) + last-sale context.
  const pos = readSrc('resources/js/pages/SaleInvoice/BarcodePos.jsx');
  assert.match(pos, /getAutoOpenPrintPopup/);
  assert.match(pos, /setDocumentPrintUrl\(data\.url, \{ mintUrl, title: "Sale receipt" \}\)/);
});

test('settings gallery: customs CRUD + editor options + auto-open toggle', () => {
  const gallery = readSrc('resources/js/components/settings/PrintTemplateGallery.jsx');
  assert.match(gallery, /data-testid="print-template-gallery"/);
  assert.match(gallery, /axios\.get\("\/api\/print-templates"\)/);
  assert.match(gallery, /axios\.post\("\/api\/print-templates"/);
  assert.match(gallery, /axios\.put\(`\/api\/print-templates\//);
  assert.match(gallery, /axios\.delete\(`\/api\/print-templates\//);
  assert.match(gallery, /Create New Template/);
  // Builder owns the editor: grouped options, live preview, drag-drop.
  const builder = readSrc('resources/js/components/settings/PrintTemplateBuilder.jsx');
  for (const key of ['showLogo', 'showStoreInfo', 'footerNote', 'showCode', 'showBatch',
    'showExpiry', 'showDiscount', 'showTax', 'showCustomer', 'showDosage',
    'returnPolicy', 'paperWidthMm', 'paperHeightMm', 'contentWidthMm']) {
    assert.match(builder, new RegExp(key), key);
  }
  assert.match(gallery, /PrintTemplateBuilder/);
  assert.match(builder, /template_def=/);
  assert.match(builder, /draggable/);
  assert.match(builder, /moveSection/);
  // Dropdowns render from the canonical selects — no local value list
  // that can drift from the backend enums again.
  assert.match(builder, /TEMPLATE_OPTION_SELECTS/);
  assert.match(gallery, /defaultOptionsForBase/);
  assert.match(gallery, /sanitizeTemplateOptions/);
  assert.doesNotMatch(gallery + builder, /const SELECTS|CUSTOM_OPTION_DEFAULTS/);
  assert.doesNotMatch(gallery + builder, /"centered"/);
  const settings = readSrc('resources/js/components/settings/PrinterSetting.jsx');
  assert.match(settings, /<PrintTemplateGallery/);
  assert.match(settings, /saveDefaultTemplate\('thermal_template'/);
  assert.match(settings, /Auto-open print preview after a POS sale/);
  assert.match(settings, /Printer Paper Size &amp; Scale/); // Option A step-by-step calibration
  assert.match(settings, /handleRulerSlip/);
});

test('lifecycle: dialogPrint result normalization (structured + boolean)', () => {
  assert.deepEqual(normalizeDialogPrintResult({ status: 'printed' }), { status: 'printed' });
  assert.equal(normalizeDialogPrintResult({ status: 'cancelled', error: 'Print job canceled' }).status, 'cancelled');
  assert.deepEqual(
    normalizeDialogPrintResult({ status: 'error', error: 'No printer' }),
    { status: 'error', error: 'No printer' }
  );
  // Defensive legacy booleans / junk: never crash, never fake a cancel.
  assert.deepEqual(normalizeDialogPrintResult(true), { status: 'printed' });
  assert.equal(normalizeDialogPrintResult(false).status, 'error');
  assert.equal(normalizeDialogPrintResult(undefined).status, 'error');
  assert.equal(normalizeDialogPrintResult({ status: 'weird' }).status, 'error');
});

test('lifecycle: Electron detection via bridge or user-agent', () => {
  assert.equal(isElectronPrintEnvironment({ karobarElectron: {}, userAgent: 'Chrome' }), true);
  assert.equal(isElectronPrintEnvironment({ karobarElectron: null, userAgent: 'Mozilla Electron/31.0' }), true);
  assert.equal(isElectronPrintEnvironment({ karobarElectron: null, userAgent: 'Mozilla Chrome/126' }), false);
  assert.equal(isElectronPrintEnvironment(), false);
});

test('lifecycle: second openPrintPopup while printing is rejected, not dispatched', async () => {
  setPrintPopupPrinting(true);
  try {
    assert.equal(isPrintPopupPrinting(), true);
    assert.equal(await openPrintPopup({ url: '/print/x' }), false);
  } finally {
    setPrintPopupPrinting(false);
  }
  assert.equal(isPrintPopupPrinting(), false);
});

test('lifecycle: popup state machine — close on printed, preview on cancel/error', () => {
  const popup = readSrc('resources/js/components/PrintPopup.jsx');
  assert.match(popup, /useState\("idle"\)/); // idle | printing
  assert.match(popup, /result\.status === "printed"[\s\S]*?closeNow\(true\)/);
  assert.match(popup, /result\.status === "cancelled"[\s\S]*?returnToPreview\(\{\s*notice: "Printing stopped/);
  assert.match(popup, /returnToPreview\(\{\s*error: `Printing failed/);
  // Cancel/failure path must not resolve the job.
  const rtp = popup.slice(popup.indexOf('const returnToPreview'), popup.indexOf('// Never leave the shared lock'));
  assert.doesNotMatch(rtp, /resolve/);
  assert.match(rtp, /unlockPrinting\(\)/);
  // Visible error banner + cancel notice, preview retained (job untouched).
  assert.match(popup, /role="alert" data-testid="print-popup-error"/);
  assert.match(popup, /role="status" data-testid="print-popup-notice"/);
  // Missing Electron bridge: visible error, and the Electron branch
  // returns before any browser-iframe fallback can run.
  assert.match(popup, /typeof electron\?\.dialogPrint !== "function"/);
  assert.match(popup, /Electron print bridge \(dialogPrint\) is missing/);
  assert.ok(
    popup.indexOf('if (isElectron)') < popup.indexOf('iframeRef.current?.contentWindow'),
    'Electron branch precedes browser fallback'
  );
  // Browser fallback: afterprint closes, no 600ms focus hack, timeout
  // returns to preview with an error.
  assert.match(popup, /BROWSER_PRINT_TIMEOUT_MS = 60_000/);
  assert.doesNotMatch(popup, /addEventListener\("focus"|setTimeout\(finish, 600\)/);
  assert.match(popup, /No response from the browser print dialog/);
});

test('lifecycle: synchronous lock — no close/duplicate/template switch while printing', () => {
  const popup = readSrc('resources/js/components/PrintPopup.jsx');
  // Lock is taken before the dialogPrint await.
  const handlePrint = popup.slice(popup.indexOf('const handlePrint'));
  assert.ok(
    handlePrint.indexOf('lockPrinting();') < handlePrint.indexOf('await electron.dialogPrint'),
    'lock before await'
  );
  assert.match(popup, /printingRef\.current = true;\s*setPrintPopupPrinting\(true\)/);
  // Esc/Enter, backdrop, X, Cancel all gated; Print + picker disabled.
  assert.match(popup, /if \(printingRef\.current\) \{\s*\/\/ No close/);
  assert.match(popup, /const requestClose = useCallback\(\(\) => \{\s*if \(printingRef\.current\) return;/);
  assert.match(popup, /if \(e\.target === e\.currentTarget\) requestClose\(\)/);
  assert.match(popup, /onClick=\{requestClose\} disabled=\{printing\} aria-label="Close print preview"/);
  assert.match(popup, /onClick=\{requestClose\} disabled=\{printing\}/); // Cancel
  assert.match(popup, /onClick=\{handlePrint\} disabled=\{printing \|\| switching\}/);
  assert.match(popup, /disabled=\{switching \|\| printing\}/); // template picker
  // A second open event while printing resolves false, never replaces.
  assert.match(popup, /if \(printingRef\.current\) \{\s*\/\/ Never replace the popup mid-print[\s\S]*?detail\.resolve\?\.\(false\)/);
  // switchTemplate uses refs, not stale state closures.
  assert.match(popup, /next === templateRef\.current/);
  assert.match(popup, /if \(printingRef\.current\) return;\s*if \(switchingRef\.current\) \{/); // arrows queue mid-switch
  assert.match(popup, /switchingRef\.current = true;/);
  // printHelper shortcut paths check the shared lock.
  const helper = readSrc('resources/js/utils/printHelper.js');
  assert.equal((helper.match(/if \(isPrintPopupPrinting\(\)\) return/g) || []).length >= 3, true);
  assert.match(helper, /if \(isPrintPopupPrinting\(\)\) return Promise\.resolve\(false\);/);
});

test('lifecycle: Electron main structured result, cancel vs error, silent forced', () => {
  const main = readSrc('electron/main.cjs');
  const printSection = main.slice(
    main.indexOf('// ---- Dialog Printing ----'),
    main.indexOf("ipcMain.handle('tabs:getState'")
  );
  assert.match(printSection, /status: 'printed'/);
  assert.match(printSection, /status: 'cancelled'/);
  assert.match(printSection, /status: 'error'/);
  assert.match(printSection, /function isPrintCancellation\(failureReason\) \{\s*return \/cancel\/i/);
  assert.match(printSection, /isPrintCancellation\(failureReason\)/);
  // Load failure and bad payload are errors, not boolean false.
  assert.match(printSection, /offscreen direct print error:[\s\S]*?return \{ status: 'error'/);
  assert.match(printSection, /return \{ status: 'error', error: 'No print document was provided\.' \};/);
  assert.doesNotMatch(printSection, /resolve\(Boolean\(success\)\)/);
  // silent:true enforced in main regardless of renderer payload;
  // payload stripped to url/html only.
  assert.match(printSection, /opts\.silent = true;/);
  assert.match(printSection, /const safePayload = \{/);
  assert.doesNotMatch(printSection, /payload\.silent\s*[,)=]/);
  const preload = readSrc('electron/shell/tab-preload.cjs');
  assert.match(preload, /dialogPrint: \(payload\) => ipcRenderer\.invoke\('tab:dialogPrint', \{/);
  assert.doesNotMatch(preload, /silent:\s*(true|payload)/);
});

import { cycleTemplateId } from '../../resources/js/utils/printTemplates.js';

test('keyboard: ArrowDown/Up cycle templates with wrap at both ends', () => {
  const list = [{ id: 'classic' }, { id: 'compact' }, { id: 'advanced' }];
  assert.equal(cycleTemplateId(list, 'classic', 1), 'compact');
  assert.equal(cycleTemplateId(list, 'advanced', 1), 'classic'); // wraps down
  assert.equal(cycleTemplateId(list, 'classic', -1), 'advanced'); // wraps up
  assert.equal(cycleTemplateId(list, 'compact', -1), 'classic');
  // Legacy/unknown current enters at first (Down) / last (Up).
  assert.equal(cycleTemplateId(list, 'standard', 1), 'classic');
  assert.equal(cycleTemplateId(list, 'standard', -1), 'advanced');
  assert.equal(cycleTemplateId([], 'classic', 1), 'classic');
  assert.equal(cycleTemplateId(null, null, 1), null);
});

test('keyboard: popup wires arrows/Enter/Esc, typing guard, scroll-into-view', () => {
  const src = readSrc('resources/js/components/PrintPopup.jsx');
  assert.match(src, /cycleTemplateId\(templatesRef\.current/);
  assert.match(src, /ArrowDown.*\? 1 : -1/);
  assert.match(src, /isContentEditable/); // typing guard
  assert.match(src, /scrollIntoView\(\{ block: "nearest" \}\)/);
  assert.match(src, /pendingTemplateRef/); // rapid arrows queue, not drop
  assert.match(src, /↑↓ template · Enter prints/);
  // Enter still goes through the locked handlePrint (no double print).
  assert.match(src, /if \(e\.key === "Enter"\) \{[^}]*handlePrint\(\)/s);
});

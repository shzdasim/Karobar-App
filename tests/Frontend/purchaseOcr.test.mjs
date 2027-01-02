import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const read = (p) => fs.readFileSync(new URL("../../" + p, import.meta.url), "utf8");

test("purchase OCR setting defaults OFF everywhere", () => {
  const ctx = read("resources/js/context/SaleSystemContext.jsx");
  assert.match(ctx, /purchaseOcrEnabled: false/); // no-provider fallback
  assert.match(ctx, /useState\(false\)/);
  assert.match(ctx, /data\?\.purchase_ocr_enabled/);
  const setting = read("resources/js/components/settings/settingsForm.js");
  assert.match(setting, /purchase_ocr_enabled: false/); // form default
  assert.match(setting, /purchase_ocr_enabled: data\.purchase_ocr_enabled===undefined\?false:Boolean\(Number\(data\.purchase_ocr_enabled\)\)/);
  assert.match(setting, /appendField\(fd, fields, "purchase_ocr_enabled", form\.purchase_ocr_enabled \? "1" : "0"\)/);
  assert.match(read("resources/js/pages/Setting.jsx"), /PurchaseOcrSetting/);
  assert.match(read("resources/js/components/settings/settingsCatalog.js"), /ocr scan photo/); // settings search keywords
  const card = read("resources/js/components/settings/PurchaseOcrSetting.jsx");
  assert.match(card, /Purchase Invoice Scanning/);
  assert.match(card, /Nothing is saved automatically/);
  assert.match(card, /Sale price is never changed/);
  assert.match(card, /Works offline/);
});

test("OCR panel is gated: setting ON and no purchase_order_id", () => {
  const create = read("resources/js/pages/PurchaseInvoice/Create.jsx");
  assert.match(create, /purchaseOcrEnabled && !orderId/);
  assert.match(create, /<PurchaseOcrPanel onApply=/);
  // Apply prefills + remounts the form (tax-ON and legacy-OFF alike)
  assert.match(create, /setInitialData\(data\); setFormKey/);
});

test("panel scans, reviews, aliases and prefills — never auto-posts or creates products", () => {
  const panel = read("resources/js/components/PurchaseOcrPanel.jsx");
  assert.match(panel, /\/api\/purchase-ocr\/status/);
  assert.match(panel, /\/api\/purchase-ocr\/scan/);
  assert.match(panel, /\/api\/purchase-ocr\/alias/);
  assert.match(panel, /\/api\/purchase-ocr\/prefill/);
  assert.match(panel, /\/api\/products\/search/); // product search fallback
  assert.match(panel, /Remember for this supplier/);
  assert.match(panel, /remember: true/); // alias checkbox default checked
  assert.match(panel, /Sale price check/); // flagged, never auto-changed
  assert.match(panel, /Purchase price changed/);
  assert.match(panel, /duplicate/); // duplicate warning banner
  assert.match(panel, /Escape/); // Esc discards review
  // No invoice posting / product creation from the panel
  assert.doesNotMatch(panel, /axios\.post\("\/api\/purchase-invoices"/);
  assert.doesNotMatch(panel, /axios\.post\("\/api\/products"/);
  assert.doesNotMatch(panel, /Create product|New product/);
  // Rows without a picked product block apply
  assert.match(panel, /missingProduct/);
  assert.match(panel, /never created automatically/);
});

test("panel warms up on mount and learns once on apply (alias only as fallback)", () => {
  const panel = read("resources/js/components/PurchaseOcrPanel.jsx");
  assert.match(panel, /axios\.post\("\/api\/purchase-ocr\/warmup"\)\.catch/); // fire-and-forget
  assert.match(panel, /axios\.post\("\/api\/purchase-ocr\/learn"/);
  assert.match(panel, /supplier_name_printed:/);
  assert.match(panel, /result\?\.supplier_name_printed/); // printed name feeds template learning
  assert.match(panel, /format: result\?\.template\?\.format/);
  assert.match(panel, /preselected: Boolean\(r\.preselected\)/);
  assert.match(panel, /remember: Boolean\(r\.remember\)/);
  assert.match(panel, /scanned,/); // original scanned snapshot per row
  assert.match(panel, /corrected: confirmedRows\[i\]/);
  assert.match(panel, /_scanned: \{ \.\.\.r \}/); // snapshot kept from scan response
  // learn runs after prefill, before onApply; failure warns, never blocks
  assert.ok(panel.indexOf("/api/purchase-ocr/prefill") < panel.indexOf("/api/purchase-ocr/learn"));
  assert.ok(panel.indexOf("/api/purchase-ocr/learn") < panel.indexOf("onApply(withChosenSupplier(data"));
  assert.match(panel, /fall back to per-row \/alias/);
  assert.match(panel, /never blocks applying/);
  // preselected rows also get the remember checkbox (default checked)
  assert.match(panel, /\(row\.pickedChanged \|\| row\.preselected\) && row\.product_id/);
});

test("duplicate banner: exact vs possible, exact needs acknowledgement", () => {
  const panel = read("resources/js/components/PurchaseOcrPanel.jsx");
  assert.match(panel, /result\?\.duplicate\?\.exists/);
  assert.match(panel, /severity === "exact"/);
  assert.match(panel, /exact duplicate/);
  assert.match(panel, /possible duplicate/);
  assert.match(panel, /duplicate\.posted_number/);
  assert.match(panel, /duplicate\.posted_date/);
  assert.match(panel, /duplicate\.total_amount/);
  assert.match(panel, /duplicate\.exact_total_match/);
  assert.match(panel, /duplicate\.reason/);
  assert.match(panel, /This is not a duplicate — enter it anyway/);
  assert.match(panel, /!\(duplicateExact && !duplicateAck\)/); // blocks canApply
});

test("flag badges show values; summary chips and live total check", () => {
  const panel = read("resources/js/components/PurchaseOcrPanel.jsx");
  assert.match(panel, /Sale price check: MRP \$\{fmt\(f\.mrp\)\} vs your \$\{fmt\(f\.existing_pack_sale_price\)\}/);
  assert.match(panel, /— not changed/);
  assert.match(panel, /Purchase price changed: TP \$\{fmt\(tp\)\} vs your \$\{fmt\(f\.existing_pack_purchase_price\)\}/);
  assert.match(panel, /existing_pack_purchase_price/);
  for (const chip of ["rows`", "Matched \\$\\{statusCounts\\.auto\\}", "Remembered \\$\\{statusCounts\\.alias\\}",
    "Check \\$\\{statusCounts\\.review\\}", "No match \\$\\{statusCounts\\.none\\}",
    "Flags \\$\\{flagsCount\\}", "Sale checks \\$\\{saleChecksCount\\}"]) {
    assert.match(panel, new RegExp(chip));
  }
  // live total: sum(net)+sum(adv) vs invoice.total, green within 1 else amber
  assert.match(panel, /invoice\.adv_in_net \? 0 : \(numOrNull\(r\.adv\)/);
  assert.match(panel, /Math\.abs\(totalDiff\) <= 1/);
  assert.match(panel, /Total check: rows/);
  // row arithmetic badge
  assert.match(panel, /qty \* tp \* \(1 - \(numOrNull\(row\.disc_pct\) \|\| 0\) \/ 100\)/);
  assert.match(panel, /Math\.abs\(diff\) > 1\.5/);
  assert.match(panel, /row math diff/);
});

test("template and learning badges", () => {
  const panel = read("resources/js/components/PurchaseOcrPanel.jsx");
  assert.match(panel, /result\.template\?\.remembered/);
  assert.match(panel, /Supplier layout remembered/);
  assert.match(panel, /confirmed \$\{result\.template\.times_confirmed\}x/);
  assert.match(panel, /result\.learning\?\.corrections_applied/);
  assert.match(panel, /learned correction\(s\) applied/);
});

test("keyboard review: Enter walk, arrows, F2/F4, apply shortcut, autofocus", () => {
  const panel = read("resources/js/components/PurchaseOcrPanel.jsx");
  assert.match(panel, /ROW_FIELDS = \["mrp", "tp", "qty", "bonus", "batch", "expiry", "amount", "disc_pct", "disc_amt", "gst", "further", "add_gst", "adv", "wht", "net"\]/);
  assert.match(panel, /e\.shiftKey \? -1 : 1/); // Shift+Enter = previous
  assert.match(panel, /ArrowDown.*ArrowUp|ArrowUp/);
  assert.match(panel, /data-ocr-field=\{field\}/);
  assert.match(panel, /e\.key === "F2"/);
  assert.match(panel, /e\.key === "F4"/);
  assert.match(panel, /isProblemRow/);
  assert.match(panel, /e\.ctrlKey && e\.key === "Enter"/);
  assert.match(panel, /e\.altKey && \(e\.key === "a"/);
  assert.match(panel, /if \(canApply\) apply\(\)/);
  assert.match(panel, /Keyboard: Enter = next field/); // visible hint bar
  assert.match(panel, /F2 = first problem row/);
  assert.match(panel, /Ctrl\+Enter or Alt\+A = Apply/);
  assert.match(panel, /onFocus=\{mode === "decimal" \? \(e\) => e\.target\.select\(\)/); // numeric select-all
  assert.match(panel, /supplierInputRef\.current\?\.focus\(\)/); // autofocus supplier if missing
  assert.match(panel, /rows\.findIndex\(isProblemRow\)/); // autofocus first problem
  // Enter still never submits the purchase invoice
  assert.match(panel, /Enter inside the review must never submit/);
});

test("scan tools are collapsed behind Scan Invoice button; English only", () => {
  const panel = read("resources/js/components/PurchaseOcrPanel.jsx");
  // Collapsed by default: autoOpen defaults false.
  assert.match(panel, /autoOpen = false/);
  assert.match(panel, /const \[open, setOpen\] = useState\(autoOpen/);
  assert.match(panel, /data-purchase-ocr-open/);
  assert.match(panel, /Scan Invoice/);
  assert.match(panel, /data-purchase-ocr-close/);
  assert.match(panel, /Scan with Phone/);
  assert.doesNotMatch(panel, /bhejein|chunein|karein|ho gaya|mil gaya|intezar|dabayein|Photo lein|Bhej dein|same Wi-Fi par|aur PC|yahan khul|parh rahe/);
  const phone = read("server/src/services/purchaseOcr/capturePage.js");
  assert.match(phone, /Send Invoice Photo/);
  assert.match(phone, /Take Photo/);
  assert.match(phone, /Choose from Gallery or PDF/);
  assert.doesNotMatch(phone, /bhejein|chunein|karein|ho gaya|mil gaya|intezar|dabayein|Photo lein|Bhej dein|rabta|koshish|banayein/);
});

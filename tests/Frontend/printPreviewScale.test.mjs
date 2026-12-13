import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  A4_HEIGHT_PX, A4_WIDTH_PX, fitPageScale,
} from "../../resources/js/utils/printPreviewScale.js";

test("A4 page is 210x297mm in CSS px", () => {
  assert.ok(Math.abs(A4_WIDTH_PX - 793.7) < 1);
  assert.ok(Math.abs(A4_HEIGHT_PX - 1122.5) < 1);
});

test("fitPageScale fits full page by height when height binds", () => {
  const s = fitPageScale(900, 700);
  assert.ok(A4_HEIGHT_PX * s <= 700);
  assert.ok(A4_WIDTH_PX * s <= 900);
  assert.ok(s > 0.6 && s < 0.65);
});

test("fitPageScale fits by width for thumbnails", () => {
  const s = fitPageScale(240, 0);
  assert.ok(Math.abs(A4_WIDTH_PX * s - 240) < 1);
  // full page height visible, not a 120px slice
  assert.ok(A4_HEIGHT_PX * s > 300);
});

test("fitPageScale never upscales by default, safe before measure", () => {
  assert.equal(fitPageScale(4000, 4000), 1);
  const s = fitPageScale(0, 0);
  assert.ok(s > 0 && s <= 1);
});

test("popup, gallery, builder all use fit-page A4 preview", () => {
  const popup = readFileSync(new URL("../../resources/js/components/PrintPopup.jsx", import.meta.url), "utf8");
  const gallery = readFileSync(new URL("../../resources/js/components/settings/PrintTemplateGallery.jsx", import.meta.url), "utf8");
  const builder = readFileSync(new URL("../../resources/js/components/settings/PrintTemplateBuilder.jsx", import.meta.url), "utf8");
  assert.match(popup, /fitPageScale/);
  assert.match(popup, /Fit page/);
  assert.match(popup, /ScaledPagePreviewFrame/);
  assert.match(gallery, /ScaledPagePreviewFrame/);
  assert.match(builder, /fitPageScale/);
  assert.match(builder, /297/);
});

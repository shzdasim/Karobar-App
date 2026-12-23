# Purchase-invoice OCR accuracy — adding invoices

This folder holds saved OCR results and the ground truth (the true values,
read by a human from the invoice) used to measure OCR accuracy. The harness
is `scripts/ocr-accuracy.mjs`. It only measures — it never posts stock or
money, and nothing here is pushed automatically.

## Run it

```sh
node scripts/ocr-accuracy.mjs                 # replay saved OCR fixtures
node scripts/ocr-accuracy.mjs --images        # OCR the photos, measure speed
node scripts/ocr-accuracy.mjs --out report.md --json report.json
```

Exit code 1 means a Phase 0 gate with data failed. That is expected today:
only 2 invoices are in the set, and the saved Premier OCR is clipped at the
right edge (qty/amount/net unreadable). Gates become meaningful after many
more invoices (Phase 0 plan: 60–100 invoices, 10+ suppliers).

Phase 0 gates: qty / rate (tp) / amount ≥ 97% exact, row recall ≥ 95%,
product top-1 ≥ 90%, supplier / invoice no / date / total ≥ 97%,
batch / expiry ≥ 95%, OCR p95 ≤ 5 seconds/page (images mode only).

## Add a new invoice

1. **Photo.** Take a clear, straight photo of the full invoice (all pages).
   Keep the photo file — it is the source of truth.
2. **Save the OCR result or the photo path.** Either:
   - run the scan in Karobar / the OCR engine and save its lines as
     `<supplier>-<invoice-no>.ocr.json` in this folder
     (shape: `{ "lines": [{ "x":…, "y":…, "x1":…, "y1":…, "text":…, "conf":… }] }`,
     one file per page), **or**
   - put the photo path in the case's `images` list and run with `--images`
     (this also measures seconds/page for the speed gate).
3. **Write the ground truth by hand** from the photo — never copy OCR output
   into it, or the test proves nothing. Add a case to
   `accuracy-manifest.json` (paths are relative to this folder):

   ```json
   {
     "id": "premier-73841",
     "supplier": "Premier Sales (Private) Limited",
     "pages": ["premier-73841-page1.ocr.json", "premier-73841-page2.ocr.json"],
     "ground_truth": {
       "supplier_name": "Premier Sales (Private) Limited",
       "invoice": { "number": "73841", "date": "2026-12-22", "total": 11541,
                    "gst": 375.79, "add_gst": 31.98, "advance_tax": 57.42 },
       "rows": [
         { "invoice_name": "ENSURE POWDER VANILLA 200GM", "mrp": 1288.14,
           "tp": 1185.09, "qty": 1, "bonus": 0, "batch": "1267818",
           "expiry": "1-28", "amount": 1185, "gst": 231.87, "add_gst": 0,
           "net": 1417, "adv": 7.08 }
       ]
     }
   }
   ```

   Rules:
   - Date as `YYYY-MM-DD`, expiry as `M-YY` (e.g. `1-28`).
   - **Omit a field the invoice does not print** (e.g. no batch column →
     leave `batch`/`expiry` out). Omitted fields are not scored. A printed
     `0.00` is written as `0` and is scored.
   - Check each row: `qty × tp` should equal `amount` (before discount/tax).
     If it does not, re-read the photo — ground truth must be right.
   - Optional product matching: add `"products_file": "products.json"`
     (array of `{id, name, brand, pack_size}`) to the case and
     `"product_id": <id>` to rows whose true product is known. The harness
     then scores product top-1.
4. **Run the harness** and read the per-case table + mismatch list. A new
   supplier layout that scores low is a finding, not a reason to edit the
   ground truth.
5. **Keep both trees in step:** copy new/changed files here, plus
   `scripts/ocr-accuracy.mjs` and `server/tests/ocr-accuracy.test.mjs`,
   byte-identical to the other branch tree (`karobar-tax-nodejs` ⇄
   `karobar-tax-city`), then run
   `node --test server/tests/ocr-accuracy.test.mjs` in both.

## Current cases

- `premier-73841` — Premier Sales, 13 rows, 2 pages. Saved Phase 0 OCR is
  right-edge clipped: names/tp/batch read well, qty/amount/net/expiry
  mostly missing. Re-OCR the photos with `--images` once they are added as
  `images` to measure the current engine instead of the old fixture.
- `ch-600596` — CH.COSM&GSTORE, 31 rows, 1 page. No batch/expiry/tax
  columns; amount sum 42,971, net payable 42,970 after a −1 adjustment.

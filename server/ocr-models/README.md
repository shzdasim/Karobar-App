# Purchase-invoice OCR models (not in git)

PP-OCRv6-small detection + recognition and PP-OCRv5 arabic recognition
ONNX models for the purchase-invoice OCR feature (Settings
`purchase_ocr_enabled`, default OFF). Fully offline, no paid API.

The `.onnx` binaries (38MB total) are gitignored and must NOT be pushed.
Packaging is done: they ship with the full installer via electron-builder
`extraResources` into `resources/ocr-models/` (main.cjs passes
`KAROBAR_OCR_MODELS_DIR`), onnxruntime-node is packaged + asarUnpacked
and pruned per platform in CI, and minShellVersion was bumped so old
shells are offered the full installer (patch updates cannot carry
models or native binaries). CI fetches the models before packaging:

    node scripts/fetch-ocr-models.mjs          # download + verify
    node scripts/fetch-ocr-models.mjs --check  # verify only

That script downloads `inference.onnx`/`inference.yml` from the pinned
official PaddlePaddle Hugging Face repos (PP-OCRv6_small_det_onnx,
PP-OCRv6_small_rec_onnx, arabic_PP-OCRv5_mobile_rec_onnx at fixed
commit revisions) and verifies SHA-256 against the table below,
failing loud on any mismatch. Run it locally too for dev testing
(or copy from the Phase 0 prototype `karobar-ocr-phase0/models/`).
The `.yml` character dictionaries are small and stay in git.

| File | Size | SHA-256 |
| --- | --- | --- |
| v6_small_det.onnx | 9.5MB | d73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e |
| v6_small_rec.onnx | 21MB | 5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634 |
| v5_arabic_rec.onnx | 7.7MB | 799113ebf267fbe742deb99eb36e8d42c9ddc5291ceacf92add41b4d52a59110 |
| v6_small_rec.yml | 148KB | ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1 |
| v5_arabic_rec.yml | 6.1KB | 21368419e6c016c31db55d316d59e11c128e1913e6e6fe10287084710043d3a6 |

Verify before packaging: `sha256sum server/ocr-models/*`

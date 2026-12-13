// Pharmacy clinical endpoints — mirrors the .NET Windows app
// (SaleInvoiceController: UpdateDosages, UploadPrescription, DeletePrescription,
// DosageLabelsUrl, PrintDosageLabels; Setting entity clinical flags).
//
// There are NO /api/pharmacy-clinical/* settings routes here, because .NET has
// none either: the clinical settings live in the generic settings row
// (GET/POST /api/settings — see the patch notes for server/src/routes/settings.js
// in the handoff report). Only the sale-invoice clinical endpoints exist, under
// their exact .NET URLs.
//
// MOUNT (server/src/index.js, after the /api/sale-invoices mount — paths below
// are absolute, so mount with no prefix):
//   app.use(require('./routes/pharmacyClinical'));
//
// PERMISSIONS: reuses existing permissions only — no new permission names.
//   sale-invoice.view / sale-invoice.create / sale-invoice.update
//
// DB COLUMNS REQUIRED (server/migrations/2026-12-01-pharmacy-clinical.sql):
//   sale_invoice_items.dosage_instruction, products.default_dosage,
//   sale_invoices.prescription_image_path, sale_invoices.prescription_no,
//   settings.dosage_sticker_config (JSON).
const express = require('express');
const path = require('path');
const fs = require('fs');
const { pool } = require('../db');
const { authMiddleware, requirePerm } = require('../auth');
const { signedUrl, signedStorageUrl, requireSignedOrBearer } = require('../services/signedUrls');
const dosageScope = (id, q) => `print:dosage_labels:${id}:width_mm=${q.width_mm||''}:height_mm=${q.height_mm||''}:auto_print=${q.auto_print||''}:printer_mode=${q.printer_mode||''}`;
const { checkStringLengths } = require('../crud');
const { serialize } = require('../helpers');
const { resolvePrintGeometry, printMetaContent } = require('../services/printGeometry');

const router = express.Router();

// Default sticker config — identical to DEFAULT_STICKER_CONFIG in
// resources/js/components/settings/PharmacyClinicalSetting.jsx (mirrors .NET).
const DEFAULT_STICKER_CONFIG = {
  preset_key: '72x35', width_mm: 72, height_mm: 35,
  printer_mode: 'receipt_roll', template: 'classic', font_scale: 'normal',
  font_size_header: 9.0, font_size_patient: 8.5, font_size_product: 11.0,
  font_size_dosage: 10.5, font_size_footer: 8.0,
  font_weight_header: 800, font_weight_patient: 700, font_weight_product: 900,
  font_weight_dosage: 800, font_weight_footer: 700,
  show_shop_name: true, show_invoice_meta: true, show_patient: true,
  show_quantity: true, show_batch: true, show_expiry: true, show_doctor: false,
  footer_note: 'Keep out of reach of children',
  margin_top_mm: 0, margin_bottom_mm: 4, margin_left_mm: 0, margin_right_mm: 0,
  contrast_mode: 'high_contrast', scale_mode: 'auto', preferred_printer: '',
};

const PRESCRIPTION_MIME_TYPES = new Set([
  'image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf',
]);
const PRESCRIPTION_MAX_BYTES = 5 * 1024 * 1024; // .NET limit: 5 MB

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function loadStickerConfig() {
  const [rows] = await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
  const row = rows[0] || {};
  let cfg = row.dosage_sticker_config;
  if (typeof cfg === 'string') {
    try { cfg = JSON.parse(cfg); } catch (_) { cfg = null; }
  }
  return {
    config: { ...DEFAULT_STICKER_CONFIG, ...(cfg && typeof cfg === 'object' ? cfg : {}) },
    storeName: row.store_name || 'Karobar Pharmacy',
    setting: row,
  };
}

// Minimal invoice loader for the clinical responses (mirrors the .NET
// LoadSaleInvoiceAsync shape the modals need: invoice + items with the
// product's name and default_dosage, plus the prescription attachment).
async function loadClinicalInvoice(id) {
  const [invRows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
  if (!invRows.length) return null;
  const inv = serialize(invRows[0]);
  const [itemRows] = await pool.query(
    `SELECT sii.*, p.name AS product_name, p.product_code, p.default_dosage
     FROM sale_invoice_items sii
     LEFT JOIN products p ON p.id = sii.product_id
     WHERE sii.sale_invoice_id = ? ORDER BY sii.id`,
    [id]
  );
  inv.items = serialize(itemRows).map((it) => ({
    ...it,
    product: it.product_id ? {
      id: it.product_id, name: it.product_name, product_code: it.product_code,
      default_dosage: it.default_dosage,
    } : null,
  }));
  inv.prescription_image_url = inv.prescription_image_path
    ? signedStorageUrl(inv.prescription_image_path) : null;
  return inv;
}

// Render one printable dosage-sticker HTML page for an invoice.
// Mirrors .NET RenderDosageLabelsHtmlAsync (classic/minimal/bold templates;
// Urdu-first template renders the same box with a larger dosage area).
function renderDosageLabelsHtml(invoice, items, config, storeName, opts = {}, setting = {}) {
  const wMm = Math.max(25, Math.min(150, Number(opts.width_mm || config.width_mm || 72)));
  const hMm = Math.max(15, Math.min(120, Number(opts.height_mm || config.height_mm || 35)));
  // Geometry (schema v2): sticker width is the CONTENT width. On a receipt
  // roll it sits centred on the physical 58/80mm paper (@page = paper,
  // margin 0); on a die-cut label printer the label IS the paper (exact
  // W x H @page). Previously: no @page/meta at all and sticker width +
  // padding overflowed the roll.
  const isLabelPrinter = String(config.printer_mode || '') === 'label_printer';
  const paperMm = isLabelPrinter ? wMm : (wMm <= 48 ? 58 : 80);
  const geometry = resolvePrintGeometry(setting, {
    paper: 'thermal', template: config.template || 'classic',
    overrides: {
      print_paper_width_mm: wMm,
      print_paper_size_mm: paperMm === 58 || paperMm === 80 ? paperMm : 0,
      print_margin_left_mm: 0, print_margin_right_mm: 0,
      print_margin_top_mm: 0, print_margin_bottom_mm: 0,
      print_scale_mode: config.scale_mode || setting.print_scale_mode,
      print_contrast_mode: config.contrast_mode || setting.print_contrast_mode,
    },
  });
  // Label printer: geometry clamps content to paper-2; a die-cut label is
  // exact, so restore exact label width for @page/body/meta.
  const contentMm = isLabelPrinter ? wMm : geometry.contentWidthMm;
  const leftOffsetMm = isLabelPrinter ? 0 : geometry.leftOffsetMm;
  const pageCss = isLabelPrinter ? `@page{size:${wMm}mm ${hMm}mm;margin:0;}` : geometry.pageCss;
  const meta = esc(printMetaContent(geometry, {
    effective: { ...geometry.effective, paperWidthMm: paperMm, printableWidthMm: contentMm, contentWidthMm: contentMm, leftOffsetMm },
    paperWidthMm: paperMm, labelHeightMm: hMm, printerMode: config.printer_mode || 'receipt_roll',
  }));
  const scaleMult = config.font_scale === 'compact' ? 0.9 : config.font_scale === 'large' ? 1.15 : 1;
  const px = (pt, fb) => {
    const n = Number(pt ?? fb);
    const v = Number.isFinite(n) ? Math.max(4, Math.min(28, n)) : fb;
    return Math.max(7, Math.round(v * scaleMult * 0.3528 * 3.7795));
  };
  const invDate = invoice.date ? String(invoice.date).slice(0, 10) : '';
  const stickers = items.map((it) => {
    const dosage = it.dosage_instruction || it.default_dosage
      || '1 + 0 + 1 • کھانے کے بعد (After Meal)';
    const header = config.template === 'bold'
      ? `<div class="hdr bold">${config.show_shop_name ? `<span>${esc(storeName)}</span>` : ''}${config.show_invoice_meta ? `<span>${esc(invoice.posted_number || '')} • ${esc(invDate)}</span>` : ''}</div>`
      : `<div class="hdr">${config.show_shop_name ? `<span>${esc(storeName)}</span>` : ''}${config.show_invoice_meta ? `<span>${esc(invoice.posted_number || '')} • ${esc(invDate)}</span>` : ''}</div>`;
    const patientLine = (config.show_patient || config.show_quantity || config.show_doctor)
      ? `<div class="patient" style="font-size:${px(config.font_size_patient, 8.5)}px;font-weight:${Number(config.font_weight_patient || 700)}">
           <span>${config.show_patient ? `Pt: ${esc(invoice.patient_name || '')}` : ''}${config.show_doctor && invoice.doctor_name ? `${config.show_patient ? ' • ' : ''}Dr: ${esc(invoice.doctor_name)}` : ''}</span>
           ${config.show_quantity ? `<span>Qty: ${esc(it.quantity ?? it.unit_quantity ?? 1)}</span>` : ''}
         </div>` : '';
    const footerBits = [
      config.show_batch && it.batch_number ? `B#: ${esc(it.batch_number)}` : '',
      config.show_expiry && it.expiry ? `Exp: ${esc(String(it.expiry).slice(0, 10))}` : '',
    ].filter(Boolean).join(' • ');
    return `<div class="sticker" style="min-height:${hMm}mm">
      ${(config.show_shop_name || config.show_invoice_meta) ? header : ''}
      ${patientLine}
      <div class="product" style="font-size:${px(config.font_size_product, 11)}px;font-weight:${Number(config.font_weight_product || 900)}">${esc(it.product_name || ('#' + it.product_id))}</div>
      <div class="dosage" style="font-size:${px(config.font_size_dosage, 10.5)}px;font-weight:${Number(config.font_weight_dosage || 800)}">${esc(dosage)}</div>
      <div class="footer" style="font-size:${px(config.font_size_footer, 8)}px;font-weight:${Number(config.font_weight_footer || 700)}">
        <span>${footerBits}</span>${config.footer_note ? `<span>${esc(config.footer_note)}</span>` : ''}
      </div>
    </div>`;
  }).join('\n');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="karobar-print-config" content="${meta}"><title>Dosage Stickers ${esc(invoice.posted_number || '')}</title>
<style>
  ${pageCss}
  *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  body{font-family:system-ui,"Noto Nastaliq Urdu",sans-serif;margin:0 auto 0 ${leftOffsetMm}mm;width:${contentMm}mm;padding:8px 0;color:#000;font-weight:600;background:#fff}
  .sticker{width:100%;border:1px dashed #000;border-radius:2px;padding:8px 10px;margin:0 0 8px;display:flex;flex-direction:column;justify-content:space-between;page-break-inside:avoid${isLabelPrinter ? ';page-break-after:always;break-after:page' : ''}}
  .hdr{display:flex;justify-content:space-between;gap:8px;text-transform:uppercase;line-height:1.2;border-bottom:1px solid #000;padding-bottom:2px;font-size:${px(config.font_size_header, 9)}px;font-weight:${Number(config.font_weight_header || 800)}}
  .hdr.bold{background:#000;color:#fff;padding:2px 6px;margin:-8px -10px 4px;border-bottom:none}
  .patient{display:flex;justify-content:space-between;gap:8px;margin-top:2px;line-height:1.2}
  .product{margin-top:2px;line-height:1.2;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .dosage{text-align:center;border:1px solid #000;background:#fff;border-radius:4px;padding:4px 6px;margin:4px 0;line-height:1.4}
  .footer{display:flex;justify-content:space-between;gap:8px;line-height:1}
  @media print{body{padding:0}.sticker{margin:0 0 4px;border-style:solid} .noprint{display:none}}${geometry.contrastCss}
</style></head><body>
${stickers}
<!-- auto_print removed: print popup owns printing -->
</body></html>`;
}

function deleteStorageFile(relPath) {
  if (!relPath) return;
  try {
    const base = path.join(__dirname, '..', '..', 'public', 'storage');
    const full = path.resolve(base, String(relPath));
    if (!full.startsWith(base + path.sep)) return; // containment: never delete outside storage
    if (fs.existsSync(full)) fs.unlinkSync(full);
  } catch (_) { /* best effort — a stale file is not a failed delete */ }
}

// ---- Printable dosage-labels page (public, read-only — same precedent as
// saleInvoices.js GET /:id/print: no bearer token is sent to a print window,
// so this one route is intentionally public). Defined BEFORE authMiddleware. ----
// Phase 0.4: signed-URL/Bearer only; unsigned/expired/tampered -> 403.
router.get('/:saleInvoice/dosage-labels', requireSignedOrBearer((req) => dosageScope(req.params.saleInvoice, req.query)), async (req, res, next) => {
  try {
    const invoice = await loadClinicalInvoice(req.params.saleInvoice);
    if (!invoice) return res.status(404).send('Sale invoice not found');
    const { config, storeName, setting } = await loadStickerConfig();
    const html = renderDosageLabelsHtml(invoice, invoice.items, config, storeName, {
      width_mm: req.query.width_mm, height_mm: req.query.height_mm,
      auto_print: String(req.query.auto_print || '') === '1',
    }, setting);
    if (String(req.query.json || '') === '1') return res.json({ ok: true, html });
    res.type('html').send(html);
  } catch (e) { next(e); }
});

// NOTE: no global router.use(authMiddleware) here — this router is mounted
// at /api/sale-invoices BEFORE saleInvoices, and a global auth guard would
// 401 every /api/sale-invoices/* request (including the public print page
// above and unrelated sale-invoice routes that fall through to saleInvoices).
// Each protected route carries authMiddleware explicitly instead.

// PUT /api/sale-invoices/:saleInvoice/dosages — .NET UpdateDosages.
// Body: { items: [{ id, dosage_instruction, save_as_product_default }] }
router.put('/:saleInvoice/dosages',
  authMiddleware,
  requirePerm('sale-invoice.update', 'sale-invoice.create', 'sale-invoice.view'),
  async (req, res, next) => {
    try {
      const id = req.params.saleInvoice;
      const inv = await loadClinicalInvoice(id);
      if (!inv) return res.status(404).json({ message: 'Sale invoice not found.' });
      const items = Array.isArray((req.body || {}).items) ? req.body.items : [];
      for (const item of items) {
        const itemId = Number(item && item.id);
        if (!itemId) continue;
        if (await checkStringLengths(res, 'sale_invoice_items', { dosage_instruction: item.dosage_instruction })) return;
        if (item.save_as_product_default && await checkStringLengths(res, 'products', { default_dosage: item.dosage_instruction })) return;
        const [rows] = await pool.query(
          'SELECT * FROM sale_invoice_items WHERE id = ? AND sale_invoice_id = ? LIMIT 1',
          [itemId, id]
        );
        if (!rows.length) continue;
        const dosage = String(item.dosage_instruction || '').trim();
        const dosageVal = dosage === '' ? null : dosage;
        await pool.query(
          'UPDATE sale_invoice_items SET dosage_instruction = ? WHERE id = ?',
          [dosageVal, itemId]
        );
        if (item.save_as_product_default) {
          const pid = Number(rows[0].product_id);
          if (pid > 0) {
            await pool.query(
              'UPDATE products SET default_dosage = ? WHERE id = ?', [dosageVal, pid]
            );
          }
        }
      }
      const loaded = await loadClinicalInvoice(id);
      res.json({ ok: true, message: 'Dosage instructions saved.', invoice: loaded });
    } catch (e) { next(e); }
  });

// POST /api/sale-invoices/:saleInvoice/prescription — .NET UploadPrescription.
// Multipart (global multer middleware already ran in index.js): file field
// "prescription" (jpg/png/webp/pdf, max 5 MB), optional text "prescription_no".
router.post('/:saleInvoice/prescription',
  authMiddleware,
  requirePerm('sale-invoice.update', 'sale-invoice.create'),
  async (req, res, next) => {
    try {
      const id = req.params.saleInvoice;
      const [invRows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
      if (!invRows.length) return res.status(404).json({ message: 'Sale invoice not found.' });
      const inv = invRows[0];
      const file = Array.isArray(req.files)
        ? req.files.find((f) => f.fieldname === 'prescription') : null;
      if (!file) {
        return res.status(422).json({
          message: 'The prescription file is required.',
          errors: { prescription: ['The prescription file is required.'] },
        });
      }
      // Multer already saved the file; reject invalid ones and clean up.
      const relPath = 'uploads/' + file.filename;
      if (!PRESCRIPTION_MIME_TYPES.has(String(file.mimetype || '').toLowerCase())
        || Number(file.size) > PRESCRIPTION_MAX_BYTES) {
        deleteStorageFile(relPath);
        return res.status(422).json({
          message: 'Invalid prescription file. Upload a JPG, PNG, WEBP or PDF under 5 MB.',
          errors: { prescription: ['Invalid prescription file.'] },
        });
      }
      const updates = { prescription_image_path: relPath };
      const pNo = String((req.body || {}).prescription_no || '').trim();
      if (pNo) {
        if (await checkStringLengths(res, 'sale_invoices', { prescription_no: pNo })) { deleteStorageFile(relPath); return; }
        updates.prescription_no = pNo;
      }
      const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
      const [r] = await pool.query(
        `UPDATE sale_invoices SET ${sets} WHERE id = ?`, [...Object.values(updates), id]
      );
      if (!r.affectedRows) {
        deleteStorageFile(relPath);
        return res.status(404).json({ message: 'Sale invoice not found.' });
      }
      const oldPath = inv.prescription_image_path;
      if (oldPath && oldPath !== relPath) deleteStorageFile(oldPath);
      const [fresh] = await pool.query(
        'SELECT prescription_no FROM sale_invoices WHERE id = ? LIMIT 1', [id]
      );
      res.json({
        ok: true,
        message: 'Prescription attached successfully.',
        prescription_image_path: relPath,
        prescription_image_url: signedStorageUrl(relPath),
        prescription_no: fresh[0] ? fresh[0].prescription_no : null,
      });
    } catch (e) { next(e); }
  });

// DELETE /api/sale-invoices/:saleInvoice/prescription — .NET DeletePrescription.
router.delete('/:saleInvoice/prescription',
  authMiddleware,
  requirePerm('sale-invoice.update'),
  async (req, res, next) => {
    try {
      const id = req.params.saleInvoice;
      const [rows] = await pool.query(
        'SELECT prescription_image_path FROM sale_invoices WHERE id = ? LIMIT 1', [id]
      );
      if (!rows.length) return res.status(404).json({ message: 'Sale invoice not found.' });
      const oldPath = rows[0].prescription_image_path;
      if (oldPath) {
        await pool.query(
          'UPDATE sale_invoices SET prescription_image_path = NULL WHERE id = ?', [id]
        );
        deleteStorageFile(oldPath);
      }
      res.json({ ok: true, message: 'Prescription attachment removed.' });
    } catch (e) { next(e); }
  });

// GET /api/sale-invoices/:saleInvoice/dosage-labels-url — .NET DosageLabelsUrl.
// Returns the printable page URL plus the rendered HTML (the modal prints the
// HTML via printHtmlViaIframe, since the print page carries no bearer token).
router.get('/:saleInvoice/dosage-labels-url',
  authMiddleware,
  requirePerm('sale-invoice.view', 'sale-invoice.create'),
  async (req, res, next) => {
    try {
      const id = req.params.saleInvoice;
      const invoice = await loadClinicalInvoice(id);
      if (!invoice) return res.status(404).json({ message: 'Sale invoice not found.' });
      const { config, storeName, setting } = await loadStickerConfig();
      const q = new URLSearchParams({ silent_print: '1', auto_print: '1' });
      if (req.query.width_mm) q.set('width_mm', String(req.query.width_mm));
      if (req.query.height_mm) q.set('height_mm', String(req.query.height_mm));
      if (req.query.printer_mode) q.set('printer_mode', String(req.query.printer_mode));
      const html = renderDosageLabelsHtml(invoice, invoice.items, config, storeName, {
        width_mm: req.query.width_mm, height_mm: req.query.height_mm, auto_print: true,
      }, setting);
      // Phase 0.4: mint a signed API print URL (the old unsigned SPA path
      // never rendered labels); html remains the primary print payload.
      const scopeQ = { auto_print: '1', width_mm: req.query.width_mm || '', height_mm: req.query.height_mm || '', printer_mode: req.query.printer_mode || '' };
      res.json({ ok: true, url: signedUrl(`/api/sale-invoices/${id}/dosage-labels?${q.toString()}`, dosageScope(id, scopeQ)), html });
    } catch (e) { next(e); }
  });

module.exports = router;

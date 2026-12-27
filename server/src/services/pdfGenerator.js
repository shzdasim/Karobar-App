// Binary PDF document generator using pdfkit.
//
// Share/drag-drop PDFs render the normalized print document built by
// routes/misc.js (ctx.printDoc) with the design the user selected in
// Settings (standard/minimal/detailed/compact/bold/barcode — the same
// designs as Print & Receipt Layouts / Document Sharing). This mirrors
// the HTML template renderer in routes/printPreviews.js as faithfully as
// pdfkit allows: accent colour + header banner (bold/detailed), light
// ink-saving layout (minimal), dense spacing (compact), product-code
// column + dosage (detailed), barcode column + reference strip
// (barcode), thermal vs A4 paper, shop logo/address/phone/license.
//
// NEVER dump raw database rows here: a customer receives this file.
// Only the human-labelled fields in ctx.printDoc may be printed.
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const { todayStr } = require('../helpers');
const { filterZeroTotalsRows } = require('./printTotals');
const { SOFTWARE_FOOTER, formatDiscPct, hasArabic, normalizeArabicText, wrapArabicParagraph, arabicLineRuns } = require('./invoicePrintExtras');

// Accent colours mirror SHARE_ACCENTS in routes/printPreviews.js.
const DESIGN_ACCENTS = {
  standard: '#0f172a',
  minimal: '#475569',
  detailed: '#1e40af',
  compact: '#334155',
  bold: '#047857',
  barcode: '#27272a',
  classic: '#0f172a', advanced: '#1e40af', 'pharmacy-pro': '#047857',
  'professional-pharmacy': '#0f766e', 'bold-counter': '#047857',
  'minimal-eco': '#475569', 'fbr-framed': '#1e3a8a',
  'modern-colour': '#047857', 'pharmacy-a4': '#0f766e',
  'spreadsheet-dense': '#334155', letterhead: '#1e3a8a',
  'classic-ledger': '#292524',
};

function money(sym, n) {
  const v = Number(n || 0);
  return `${sym} ${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// Logo bytes cached across PDFs (share/print hot path): the shop logo
// is re-read from disk on every document otherwise. Keyed by path +
// mtime + size, so replacing the logo file (same path) is picked up on
// the next document; a stat per document is the only remaining cost.
let logoCache = null; // { file, mtimeMs, size, buffer }
function logoBuffer(setting, showLogo) {
  if (!showLogo || !setting?.logo_path || !process.env.KAROBAR_STORAGE_DIR) return null;
  const rel = String(setting.logo_path).replace(/^\/+/, '');
  if (rel.includes('..')) return null;
  const file = path.join(process.env.KAROBAR_STORAGE_DIR, rel);
  try {
    const st = fs.statSync(file);
    if (logoCache && logoCache.file === file
      && logoCache.mtimeMs === st.mtimeMs && logoCache.size === st.size) {
      return logoCache.buffer;
    }
    const buffer = fs.readFileSync(file);
    logoCache = { file, mtimeMs: st.mtimeMs, size: st.size, buffer };
    return buffer;
  } catch { return null; }
}

function buildSharePdfBuffer(meta, ctx) {
  return new Promise((resolve, reject) => {
    try {
      const setting = ctx?.setting || {};
      const printDoc = ctx?.printDoc || null;
      // Custom template: base design palette/layout + options applied
      // (same contract as the HTML renderer in printPreviews.js).
      const custom = meta?.custom_template || null;
      const opts = custom ? custom.options : null;
      const design = custom && DESIGN_ACCENTS[custom.base] ? custom.base
        : (DESIGN_ACCENTS[meta?.pdf_template] ? meta.pdf_template : 'standard');
      const accent = DESIGN_ACCENTS[design];
      const isMinimal = design === 'minimal';
      const isDetailed = design === 'detailed';
      const isCompact = design === 'compact';
      const isBold = design === 'bold';
      const isBarcode = design === 'barcode';
      const headerStyle = opts ? opts.headerStyle : ((isBold || isDetailed) ? 'band' : 'plain');
      const showStoreInfo = !opts || opts.showStoreInfo;
      const showCode = opts ? opts.showCode : isDetailed;
      const showBarcodeValue = isBarcode && (!opts || opts.showCode);
      const showBatch = !opts || opts.showBatch;
      const showExpiry = !opts || opts.showExpiry;
      const showDiscount = !opts || opts.showDiscount;
      const showTax = !opts || opts.showTax;
      const showCustomer = !opts || opts.showCustomer;
      const showDosage = opts ? opts.detailLevel === 'full' : isDetailed;
      const showRemarks = opts ? opts.detailLevel === 'full' : (!isMinimal && !isCompact);
      const sym = ctx?.currency_symbol || setting.currency_symbol || 'Rs.';

      const rawSize = String(meta?.paper_size || 'a4').toLowerCase();
      const isThermal = rawSize === 'thermal' || rawSize === '80mm' || rawSize === '58mm';
      const pageSize = isThermal ? [226, 841] : 'A4';
      const margin = isThermal ? 14 : 40;

      const doc = new PDFDocument({
        size: pageSize,
        margin,
        info: {
          Title: String(meta?.document_title || 'Document'),
          Author: String(ctx?.store_name || 'Karobar App'),
        },
      });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // Urdu (Arabic-script) text: Helvetica has no Urdu glyphs and
      // rendered the shop note as mojibake (Malik's screenshot,
      // 2026-12-20). Tahoma ships in public/fonts (packaged).
      // fontkit shapes each Arabic word correctly, but PDFKit's LTR
      // paragraph wrapper orphans sentence-end words and collapses
      // spaces around punctuation/numbers on thermal paper
      // (SI-057034), so Arabic paragraphs are wrapped in logical
      // order and placed token-by-token right-to-left below.
      let urduFont = null;
      for (const dir of [
        path.join(__dirname, '..', '..', '..', 'public', 'fonts'),
        path.join(process.cwd(), 'public', 'fonts'),
      ]) {
        try {
          doc.registerFont('Tahoma-Bold', path.join(dir, 'Tahoma-Bold.ttf'));
          urduFont = 'Tahoma-Bold';
          break;
        } catch { /* try next location */ }
      }
      // Footer note fallback: if Urdu cannot render (font missing),
      // print the English note instead of garbled text.
      const readableNote = (note) => {
        if (!note || urduFont || !hasArabic(note)) return note;
        return setting.note_en && !hasArabic(setting.note_en) ? setting.note_en : '';
      };

      // Draw an Arabic-script paragraph with explicit RTL token
      // placement. Returns the height consumed; advances doc.y when
      // `advance` is set. Each token is shaped by fontkit on its own
      // (correct joining), spaces are explicit gaps (never collapsed),
      // and wrapping is logical-order with orphan control, so the
      // printed line reads exactly as written, right-to-left.
      const drawArabicText = (text, x, y, width, { align = 'center', fontSize = small + 0.5, advance = true, color = '#000000', lineHeightFactor = 1.65 } = {}) => {
        const spaceWidth = Math.max(fontSize * 0.32, 2.4);
        doc.font(urduFont).fontSize(fontSize);
        const measure = (token) => doc.widthOfString(token);
        const lines = wrapArabicParagraph(text, width, measure, spaceWidth);
        const lineHeight = fontSize * lineHeightFactor;
        let cursorY = y;
        for (const tokens of lines) {
          const runs = arabicLineRuns(tokens);
          const runWidths = runs.map((run) => run.tokens.reduce((sum, t) => sum + measure(t), 0)
            + spaceWidth * (run.tokens.length - 1));
          const lineWidth = runWidths.reduce((a, b) => a + b, 0) + spaceWidth * (runs.length - 1);
          let right = x + width;
          if (align === 'center') right = x + (width + lineWidth) / 2;
          else if (align === 'left') right = x + lineWidth;
          runs.forEach((run, runIndex) => {
            const runWidth = runWidths[runIndex];
            const runLeft = right - runWidth;
            let tokenX = runLeft;
            for (const token of run.tokens) {
              doc.font(urduFont).fontSize(fontSize).fillColor(color)
                .text(token, tokenX, cursorY, { lineBreak: false });
              tokenX += measure(token) + spaceWidth;
            }
            right = runLeft - spaceWidth;
          });
          cursorY += lineHeight;
        }
        const height = lines.length * lineHeight;
        if (advance) { doc.y = y + height; doc.x = margin; }
        return height;
      };
      const arabicHeight = (text, width, fontSize = small + 0.5, lineHeightFactor = 1.65) => {
        if (!urduFont || !hasArabic(text)) return fontSize * 2;
        const spaceWidth = Math.max(fontSize * 0.32, 2.4);
        doc.font(urduFont).fontSize(fontSize);
        return wrapArabicParagraph(text, width, (t) => doc.widthOfString(t), spaceWidth).length * fontSize * lineHeightFactor;
      };
      // Any Arabic-bearing field (footer, closing, remarks, party,
      // item name) goes through the RTL renderer; Latin text keeps
      // the existing PDFKit path byte-for-byte.
      const drawText = (text, x, y, width, { align = 'left', fontSize = small + 0.5, color = '#000000', lineHeightFactor } = {}) => {
        if (urduFont && hasArabic(text)) {
          return drawArabicText(text, x, y, width, { align, fontSize, color, lineHeightFactor });
        }
        doc.font('Helvetica-Bold').fontSize(fontSize).fillColor(color)
          .text(String(text ?? ''), x, y, { width, align });
        doc.x = margin;
        return doc.y - y;
      };

      const pageW = doc.page.width - margin * 2;
      const fontOptScale = opts ? ({ small: 0.92, medium: 1, large: 1.12 }[opts.fontSize] || 1) : 1;
      // Dim fix: sizes up ~1pt, pure #000 text, bold body (below).
      const base = (isThermal ? (isCompact ? 8.5 : 9.5) : (isCompact ? 10 : 11)) * fontOptScale;
      const small = base - 1.5;
      // Footer block stays compact (Malik, 2026-12-21): the Urdu note
      // and the software credit were eating thermal paper. Smaller
      // type + tighter leading, still bold black and readable.
      const footerSize = (isThermal ? 7 : 8) * fontOptScale;
      const creditSize = (isThermal ? 6.5 : 7.5) * fontOptScale;
      const titleSize = isThermal ? 13 : (isBold ? 20 : 17);
      const ensureSpace = (h) => {
        if (doc.y + h > doc.page.height - margin - 14) doc.addPage();
      };
      const rule = (color = accent, width = isMinimal ? 0.6 : 1.4) => {
        doc.moveDown(0.25);
        doc.strokeColor(color).lineWidth(width)
          .moveTo(margin, doc.y).lineTo(margin + pageW, doc.y).stroke();
        doc.moveDown(0.35);
      };

      // ---------- Header ----------
      const storeName = ctx?.store_name || setting.store_name || 'Karobar App';
      const docTitle = printDoc?.title || meta?.document_title || 'Document';
      const docNo = printDoc?.docNo || '';
      const headerLines = [];
      if (showStoreInfo && !isMinimal && setting.address) headerLines.push(String(setting.address));
      if (showStoreInfo && setting.phone_number) headerLines.push(`Ph: ${setting.phone_number}`);
      const channelLicence = (printDoc?.channel === 'wholesale' ? setting.wholesale_license_number : setting.retail_license_number) || setting.license_number;
      if (showStoreInfo && !isMinimal && !isCompact && channelLicence) headerLines.push(`Lic: ${channelLicence}`);
      const logo = logoBuffer(setting, meta?.show_logo !== false && (!opts || opts.showLogo));

      const drawHeaderText = (fg, sub) => {
        if (logo) {
          try {
            const img = doc.openImage(logo);
            const maxH = isThermal ? 36 : 54;
            const w = Math.min(pageW, (img.width / img.height) * maxH);
            doc.image(img, margin + (pageW - w) / 2, doc.y, { width: w, height: maxH });
            doc.y += maxH + 4;
          } catch { /* logo is decorative; never fail the document */ }
        }
        drawText(storeName, margin, doc.y, pageW, { align: 'center', fontSize: titleSize, color: fg });
        if (opts && opts.urduHeaderLine) {
          drawText(opts.urduHeaderLine, margin, doc.y, pageW,
            { align: 'center', fontSize: isThermal ? 10 : 12, color: fg });
        }
        doc.font('Helvetica-Bold').fontSize(small + 0.5).fillColor(sub);
        for (const line of headerLines) drawText(line, margin, doc.y, pageW, { align: 'center', fontSize: small + 0.5, color: sub });
        doc.moveDown(0.35);
        // Title pill
        const pillText = docNo ? `${docTitle}  •  #${docNo}` : docTitle;
        doc.font('Helvetica-Bold').fontSize(base);
        const pillW = Math.min(pageW, doc.widthOfString(pillText) + 20);
        const pillX = margin + (pageW - pillW) / 2;
        const pillY = doc.y;
        doc.roundedRect(pillX, pillY, pillW, base + 9, 3).fill(headerStyle === 'band' ? accent : '#000000');
        doc.fillColor('#ffffff').text(pillText, pillX, pillY + 4.5, { width: pillW, align: 'center' });
        doc.y = pillY + base + 13;
        doc.x = margin;
      };

      if (headerStyle === 'none') {
        // No store header: document title pill only.
        doc.font('Helvetica-Bold').fontSize(base);
        const pillText = docNo ? `${docTitle}  •  #${docNo}` : docTitle;
        const pillW = Math.min(pageW, doc.widthOfString(pillText) + 20);
        const pillX = margin + (pageW - pillW) / 2;
        const pillY = doc.y;
        doc.roundedRect(pillX, pillY, pillW, base + 9, 3).fill('#000000');
        doc.fillColor('#ffffff').text(pillText, pillX, pillY + 4.5, { width: pillW, align: 'center' });
        doc.y = pillY + base + 13;
        doc.x = margin;
        rule('#000000');
      } else if (headerStyle === 'band') {
        const startY = doc.y;
        // Measure by drawing on accent band: draw band first with a
        // generous height, then text over it, then continue below.
        const bandH = (logo ? (isThermal ? 40 : 58) : 0) + titleSize + ((opts && opts.urduHeaderLine) ? (isThermal ? 18 : 22) : 0) + headerLines.length * (small + 3) + base + 34;
        doc.rect(0, 0, doc.page.width, margin + bandH).fill(accent);
        doc.y = margin - 6;
        drawHeaderText('#ffffff', '#ffffff');
        doc.y = Math.max(doc.y, margin + bandH + 8);
      } else {
        drawHeaderText('#000000', '#000000');
        rule();
      }
      doc.fillColor('#000000').x = margin;

      if (isBarcode && docNo) {
        // Reference strip: pseudo bars derived from the document number
        // (visual stand-in, same approach as the HTML preview — the
        // backend has no barcode library, so not scannable).
        const bw = Math.min(pageW, isThermal ? 170 : 220);
        const bx = margin + (pageW - bw) / 2;
        const by = doc.y;
        let x = bx;
        let h = 0;
        doc.fillColor('#000000');
        for (let i = 0; i < docNo.length * 4 && x < bx + bw - 2; i++) {
          h = (docNo.charCodeAt(i % docNo.length) * (i + 7) + i * 13) % 97;
          const w = 1 + (h % 3);
          if (h % 2 === 0) doc.rect(x, by, w, 26).fill('#000000');
          x += w + 1;
        }
        doc.y = by + 28;
        doc.font('Helvetica-Bold').fontSize(small).fillColor('#000000')
          .text(docNo, margin, doc.y, { width: pageW, align: 'center', characterSpacing: 2 });
        doc.moveDown(0.4);
      }

      if (!printDoc) {
        // No normalized document (should not happen for supported
        // types): print a clean title page, never a field dump.
        doc.font('Helvetica-Bold').fontSize(base)
          .text(`${meta?.document_title || 'Document'} — ${todayStr()}`, { width: pageW });
        doc.end();
        return;
      }

      // ---------- Party + meta ----------
      if (showCustomer && printDoc.partyName) {
        drawText(`${printDoc.partyName}${printDoc.partyLabel ? `  (${printDoc.partyLabel})` : ''}`,
          margin, doc.y, pageW, { fontSize: base + 0.5 });
        doc.font('Helvetica-Bold').fontSize(small).fillColor('#000000');
        if (printDoc.partyPhone) doc.text(`Ph: ${printDoc.partyPhone}`, { width: pageW });
        if (!isMinimal && printDoc.partyAddress) drawText(String(printDoc.partyAddress), margin, doc.y, pageW, { fontSize: small });
        if (printDoc.partyLicenceLine) drawText(String(printDoc.partyLicenceLine), margin, doc.y, pageW, { fontSize: small });
        doc.fillColor('#000000');
      }
      if (printDoc.statusText) {
        doc.moveDown(0.2);
        drawText(String(printDoc.statusText), margin, doc.y, pageW, { fontSize: small });
        doc.fillColor('#000000');
      }
      const metaRows = (printDoc.meta || []).filter(([, v]) => v !== '' && v !== null && v !== undefined);
      if (metaRows.length) {
        doc.moveDown(0.3);
        const cols = isThermal ? 1 : 2;
        const colW = pageW / cols;
        doc.fontSize(small + 0.5);
        for (let i = 0; i < metaRows.length; i += cols) {
          const rowCells = metaRows.slice(i, i + cols);
          const heights = rowCells.map(([k, v]) => {
            doc.font('Helvetica-Bold');
            const labelW = doc.widthOfString(`${k}: `);
            doc.font('Helvetica-Bold');
            const valueWidth = Math.max(colW - labelW - 6, 40);
            return (urduFont && hasArabic(v))
              ? arabicHeight(String(v), valueWidth, small + 0.5)
              : doc.heightOfString(String(v), { width: valueWidth });
          });
          const rowH = Math.max(...heights, small + 2) + 2;
          ensureSpace(rowH);
          const rowY = doc.y;
          rowCells.forEach(([k, v], c) => {
            const x = margin + c * colW;
            doc.font('Helvetica-Bold').fillColor('#000000')
              .text(`${k}:`, x, rowY, { width: colW - 6, lineBreak: false });
            const labelW = doc.widthOfString(`${k}: `);
            drawText(String(v), x + labelW, rowY, Math.max(colW - labelW - 6, 40), { fontSize: small + 0.5 });
            doc.y = rowY; doc.x = margin;
          });
          doc.y = rowY + rowH;
          doc.x = margin;
        }
        doc.moveDown(0.2);
      }

      if (printDoc.message) {
        doc.moveDown(0.3);
        drawText(String(printDoc.message), margin, doc.y, pageW, { fontSize: base });
      }

      // ---------- Tables ----------
      const drawTable = ({ headers, rows, aligns, widths, footer }) => {
        const totalW = widths.reduce((a, b) => a + b, 0);
        const cols = widths.map((w) => (w / totalW) * pageW);
        const cellPad = isThermal ? 1 : (isCompact ? 2.5 : 4);
        const drawRow = (cells, { bold = false, header = false } = {}) => {
          doc.font('Helvetica-Bold').fontSize(isThermal ? base - 1 : base - 0.5);
          const cellFontSize = isThermal ? base - 1 : base - 0.5;
          const heights = cells.map((c, i) => {
            const cellWidth = cols[i] - cellPad * 2;
            if (urduFont && hasArabic(c)) {
              return String(c).split('\n').reduce((sum, part) => sum + arabicHeight(part, cellWidth, cellFontSize), 0);
            }
            doc.font('Helvetica-Bold').fontSize(cellFontSize);
            return doc.heightOfString(String(c ?? ''), { width: cellWidth });
          });
          const h = Math.max(...heights, base) + cellPad * 2;
          ensureSpace(h + 2);
          const y = doc.y;
          if (header) doc.rect(margin, y, pageW, h).fill(accent);
          let x = margin;
          cells.forEach((c, i) => {
            const cellWidth = cols[i] - cellPad * 2;
            const cellAlign = aligns?.[i] || 'left';
            if (urduFont && hasArabic(c)) {
              let cellY = y + cellPad;
              for (const part of String(c).split('\n')) {
                cellY += drawArabicText(part, x + cellPad, cellY, cellWidth, {
                  align: cellAlign === 'right' ? 'right' : cellAlign,
                  fontSize: cellFontSize, advance: false,
                  color: header ? '#ffffff' : '#000000',
                });
              }
              doc.y = y; doc.x = margin;
            } else {
              doc.font('Helvetica-Bold').fontSize(cellFontSize);
              doc.fillColor(header ? '#ffffff' : '#000000')
                .text(String(c ?? ''), x + cellPad, y + cellPad, {
                  width: cellWidth,
                  align: cellAlign,
                });
            }
            x += cols[i];
          });
          doc.y = y + h;
          doc.x = margin;
          doc.strokeColor('#000000').lineWidth(0.5)
            .moveTo(margin, doc.y).lineTo(margin + pageW, doc.y).stroke();
        };
        if (headers?.length) drawRow(headers, { header: true });
        for (const r of rows) drawRow(r);
        if (footer?.length) drawRow(footer, { bold: true });
        doc.moveDown(0.4);
      };

      const items = printDoc.items || [];
      if (items.length) {
        doc.moveDown(0.2);
        // Thermal numeric cells drop the currency symbol (totals keep
        // it): "Rs. 1,033.56" cannot fit a thermal column and wrapped
        // into unreadable fragments.
        const cellMoney = (n) => (isThermal
          ? Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
          : money(sym, n));
        const isPurchase = printDoc.itemsKind === 'purchase';
        let headers; let widths; let aligns; let rows;
        if (isPurchase && isThermal) {
          // Malik's thermal purchase spec (2026-12-11, Disc % added
          // 2026-12-20): product name, quantity (pack), pack price,
          // discount %, subtotal.
          headers = ['#', 'Item', 'Pack Qty', 'Pack Price', 'Disc %', 'Subtotal'];
          // Item widest: Disc % column (2026-12-20) must not squeeze
          // product names into word-per-line wrapping on thermal.
          widths = [0.25, 2.55, 0.95, 1.2, 1.3, 1.45];
          aligns = ['left', 'left', 'right', 'right', 'right', 'right'];
          rows = items.map((it, i) => [
            String(i + 1),
            `${it.name || ''}${it.bonus ? ` (+${it.bonus} bonus)` : ''}`,
            String(it.packQty ?? it.qty ?? ''),
            cellMoney(it.packPrice ?? it.price),
            formatDiscPct(it),
            cellMoney(it.sub),
          ]);
        } else if (isPurchase) {
          // A4 purchase: full info — pack + unit quantities/prices,
          // batch/expiry/code/discount on the detail line.
          headers = ['#', 'Item', 'Pack Qty', 'Pack Size', 'Unit Qty', 'Pack Price', 'Disc %', 'Amount'];
          widths = [0.35, 2.7, 0.9, 0.95, 0.95, 1.2, 0.85, 1.3]; // dim-fix font: headers must not wrap
          aligns = ['left', 'left', 'right', 'right', 'right', 'right', 'right', 'right'];
          if (showBarcodeValue) { headers.push('Barcode'); widths.push(1.5); aligns.push('right'); }
          rows = items.map((it, i) => {
            const detail = [];
            if (showBatch && it.batch) detail.push(`Batch: ${it.batch}`);
            if (showExpiry && it.expiry) detail.push(`Exp: ${it.expiry}`);
            if (showCode && it.code) detail.push(`Code: ${it.code}`);
            if (it.unitPrice) detail.push(`Unit price: ${money(sym, it.unitPrice)}`);
            const name = `${it.name || ''}${it.bonus ? ` (+${it.bonus} bonus)` : ''}${detail.length ? `\n${detail.join(' | ')}` : ''}`;
            const row = [
              String(i + 1), name,
              String(it.packQty ?? it.qty ?? ''),
              it.packSize ? String(it.packSize) : '',
              String(it.unitQty ?? ''),
              cellMoney(it.packPrice ?? it.price),
              formatDiscPct(it),
              cellMoney(it.sub),
            ];
            if (showBarcodeValue) row.push(it.barcode || it.code || '');
            return row;
          });
        } else {
          headers = ['#', 'Item'];
          widths = isThermal ? [0.25, 2.55] : [0.5, 4.3];
          aligns = ['left', 'left'];
          if (showCode && !isBarcode && !isThermal) { headers.push('Code'); widths.push(1.2); aligns.push('left'); }
          headers.push('Qty', 'Price', 'Disc %', 'Amount');
          widths.push(...(isThermal ? [0.75, 1.2, 1.3, 1.45] : [0.8, 1.25, 0.9, 1.35]));
          aligns.push('right', 'right', 'right', 'right');
          if (showBarcodeValue && !isThermal) { headers.push('Barcode'); widths.push(1.6); aligns.push('right'); }
          rows = items.map((it, i) => {
            const detail = [];
            if (showBatch && it.batch) detail.push(`Batch: ${it.batch}`);
            if (showExpiry && it.expiry) detail.push(`Exp: ${it.expiry}`);
            if (showCode && !isBarcode && isThermal && it.code) detail.push(`Code: ${it.code}`);
            if (showDosage && it.dosage) detail.push(String(it.dosage));
            if (it.detail) detail.push(String(it.detail));
            const name = `${it.name || ''}${it.bonus ? ` (+${it.bonus} bonus)` : ''}${detail.length ? `\n${detail.join(' | ')}` : ''}`;
            const row = [String(i + 1), name];
            if (showCode && !isBarcode && !isThermal) row.push(it.code || '');
            row.push(String(it.qty ?? ''), cellMoney(it.price), formatDiscPct(it), cellMoney(it.sub));
            if (showBarcodeValue && !isThermal) row.push(it.barcode || it.code || '');
            return row;
          });
        }
        drawTable({ headers, rows, aligns, widths });
      }

      for (const section of printDoc.sections || []) {
        ensureSpace(30);
        if (section.title) {
          drawText(String(section.title), margin, doc.y, pageW, { fontSize: base + 0.5 });
          doc.moveDown(0.2);
        }
        drawTable(section);
      }

      // ---------- Totals ----------
      // Zero/empty totals fields never print (Malik, 2026-12-14);
      // grand total always does. Same rule as the HTML renderer.
      const totals = filterZeroTotalsRows(printDoc.totals || [])
        .filter(([k]) => (showDiscount || !/discount/i.test(String(k)))
          && (showTax || !/\btax\b/i.test(String(k)) || /236H/i.test(String(k))));
      if (totals.length) {
        const boxW = isThermal ? pageW : Math.min(260, pageW);
        const boxX = margin + pageW - boxW;
        for (const [k, v, bold] of totals) {
          ensureSpace(base + 8);
          const y = doc.y;
          doc.font('Helvetica-Bold').fontSize(base).fillColor('#000000')
            .text(String(k), boxX, y, { width: boxW * 0.55 });
          doc.text(String(v), boxX + boxW * 0.55, y, { width: boxW * 0.45, align: 'right' });
          doc.y = y + base + (isCompact ? 3 : 5);
          doc.x = margin;
          if (bold) {
            doc.strokeColor(accent).lineWidth(0.8)
              .moveTo(boxX, doc.y - 2).lineTo(boxX + boxW, doc.y - 2).stroke();
          }
        }
        doc.moveDown(0.3);
      }

      // ---------- Footer ----------
      doc.x = margin;
      if (printDoc.remarks && showRemarks) {
        ensureSpace(arabicHeight(String(printDoc.remarks), pageW, footerSize, 1.45) + 4);
        drawText(`Remarks: ${printDoc.remarks}`, margin, doc.y, pageW,
          { fontSize: footerSize, lineHeightFactor: 1.45 });
      }
      if (printDoc.closing) {
        doc.moveDown(0.15);
        ensureSpace(arabicHeight(String(printDoc.closing), pageW, footerSize, 1.45) + 4);
        drawText(String(printDoc.closing), margin, doc.y, pageW,
          { align: 'center', fontSize: footerSize, lineHeightFactor: 1.45 });
      }
      const footerNote = readableNote((opts && opts.footerNote) || setting.note);
      if (footerNote) {
        doc.moveDown(0.15);
        ensureSpace(arabicHeight(String(footerNote), pageW, footerSize, 1.45) + 4);
        drawText(String(footerNote), margin, doc.y, pageW,
          { align: 'center', fontSize: footerSize, lineHeightFactor: 1.45 });
      }
      if (opts && opts.showThankYou) {
        const thankYou = readableNote(opts.thankYouText || 'Thank you!');
        if (thankYou) {
          doc.moveDown(0.15);
          drawText(String(thankYou), margin, doc.y, pageW,
            { align: opts.alignment || 'center', fontSize: footerSize + 0.5, lineHeightFactor: 1.45 });
        }
      }
      if (opts && opts.returnPolicy) {
        const returnPolicy = readableNote(opts.returnPolicy);
        if (returnPolicy) {
          doc.moveDown(0.15);
          ensureSpace(arabicHeight(String(returnPolicy), pageW, footerSize, 1.45) + 4);
          drawText(String(returnPolicy), margin, doc.y, pageW,
            { align: opts.alignment || 'center', fontSize: footerSize, lineHeightFactor: 1.45 });
        }
      }
      if (printDoc.staffName) {
        doc.moveDown(0.2);
        drawText(`${printDoc.staffLabel || 'Cashier'}: ${printDoc.staffName}`, margin, doc.y, pageW, {});
      }

      // Permanent software credit (Malik, 2026-12-20): bottom of
      // every invoice, not a template option.
      ensureSpace(creditSize + 12);
      doc.moveDown(0.25);
      doc.strokeColor('#000000').lineWidth(0.8)
        .moveTo(margin, doc.y).lineTo(margin + pageW, doc.y).stroke();
      doc.moveDown(0.15);
      doc.font('Helvetica-Bold').fontSize(creditSize).fillColor('#000000')
        .text(SOFTWARE_FOOTER, margin, doc.y, { width: pageW, align: 'center' });

      // FBR fiscal block (mirrors printPreviews.js): only when FBR has
      // issued a number. QR is exactly 1 inch = 72pt square and encodes
      // the FBR invoice number itself.
      const fbrInvoiceNumber = String(printDoc.fbr_invoice_number || '').trim();
      if (fbrInvoiceNumber) {
        ensureSpace(72 + 44);
        doc.moveDown(0.4);
        doc.strokeColor('#000000').lineWidth(1.2)
          .moveTo(margin, doc.y).lineTo(margin + pageW, doc.y).stroke();
        doc.moveDown(0.3);
        doc.font('Helvetica-Bold').fontSize(small + 1).fillColor('#000000')
          .text('FBR Invoice Number', margin, doc.y, { width: pageW, align: 'center' });
        doc.font('Courier-Bold').fontSize(base).fillColor('#000000')
          .text(fbrInvoiceNumber, margin, doc.y, { width: pageW, align: 'center' });
        try {
          const qr = QRCode.create(fbrInvoiceNumber, { errorCorrectionLevel: 'M' });
          const n = qr.modules.size; const data = qr.modules.data;
          const qrSize = 72; // 1 inch in PDF points
          const cell = qrSize / (n + 4); // 2-module quiet zone each side
          const qrX = margin + (pageW - qrSize) / 2;
          const qrY = doc.y + 4;
          doc.rect(qrX, qrY, qrSize, qrSize).fill('#ffffff');
          doc.fillColor('#000000');
          for (let y = 0; y < n; y++) {
            let x = 0;
            while (x < n) {
              if (!data[y * n + x]) { x += 1; continue; }
              let w = 1;
              while (x + w < n && data[y * n + x + w]) w += 1;
              doc.rect(qrX + (x + 2) * cell, qrY + (y + 2) * cell, w * cell, cell).fill('#000000');
              x += w;
            }
          }
          doc.y = qrY + qrSize + 2;
        } catch (_) { /* number above still prints; QR failure never breaks the PDF */ }
        doc.x = margin;
        doc.font('Helvetica-Bold').fontSize(small).fillColor('#000000')
          .text('Verify on FBR Tax Asaan', margin, doc.y, { width: pageW, align: 'center' });
      }

      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

function buildReportPdfBuffer({ title, meta = [], tables = [], note = null }) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 36, info: { Title: String(title || 'Report') } });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.fontSize(16).font('Helvetica-Bold').text(String(title || 'Report'));
      doc.moveDown(0.2);
      for (const m of meta) {
        doc.fontSize(9).font('Helvetica-Bold').fillColor('#000000').text(String(m));
      }
      doc.fillColor('#000000').moveDown(0.5);

      for (const t of tables) {
        if (t.title) {
          doc.fontSize(11).font('Helvetica-Bold').text(String(t.title));
          doc.moveDown(0.2);
        }
        if (Array.isArray(t.headers) && t.headers.length) {
          doc.fontSize(8).font('Helvetica-Bold').text(t.headers.join('  |  '));
          doc.moveDown(0.15);
        }
        doc.fontSize(8).font('Helvetica-Bold');
        for (const r of (t.rows || [])) {
          doc.text((r || []).map((c) => (c === null || c === undefined ? '' : String(c))).join('  |  '));
        }
        if (Array.isArray(t.footer) && t.footer.length) {
          doc.moveDown(0.15);
          doc.fontSize(8).font('Helvetica-Bold').text(t.footer.map((c) => (c === null || c === undefined ? '' : String(c))).join('  |  '));
        }
        doc.moveDown(0.5);
      }

      if (note) {
        doc.fontSize(8).font('Helvetica-Bold').fillColor('#000000').text(String(note));
      }
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

module.exports = { buildSharePdfBuffer, buildReportPdfBuffer, DESIGN_ACCENTS };

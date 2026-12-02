// Binary PDF document generator using pdfkit.
const PDFDocument = require('pdfkit');
const { todayStr } = require('../helpers');

function buildSharePdfBuffer(meta, ctx) {
  return new Promise((resolve, reject) => {
    try {
      const sizeMap = {
        a4: 'A4',
        letter: 'LETTER',
        legal: 'LEGAL',
        a5: 'A5',
        thermal: [226, 650],
        '80mm': [226, 650],
        '58mm': [164, 650],
      };
      const rawSize = String(meta?.paper_size || 'a4').toLowerCase();
      const pageSize = sizeMap[rawSize] || 'A4';
      const isThermal = Array.isArray(pageSize);

      const doc = new PDFDocument({
        size: pageSize,
        margin: isThermal ? 12 : 40,
        info: {
          Title: String(meta?.document_title || 'Document'),
          Author: String(ctx?.store_name || 'Karobar App'),
        },
      });

      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // Header
      doc.fontSize(isThermal ? 12 : 18).font('Helvetica-Bold').text(String(ctx?.store_name || 'Karobar App'));
      doc.moveDown(0.2);
      doc.fontSize(isThermal ? 9 : 13).font('Helvetica-Bold').text(String(meta?.document_title || 'Document'));
      doc.fontSize(isThermal ? 7 : 9).font('Helvetica').fillColor('#555555')
        .text(`${meta?.filename || ''} | Date: ${todayStr()}`);
      doc.fillColor('#000000');
      doc.moveDown(0.4);

      if (ctx?.recipient_name) {
        doc.fontSize(isThermal ? 8 : 10).font('Helvetica-Bold').text(`Party: ${ctx.recipient_name}`);
        if (ctx.recipient_phone || ctx.recipient_email) {
          doc.fontSize(isThermal ? 7 : 9).font('Helvetica')
            .text([ctx.recipient_phone, ctx.recipient_email].filter(Boolean).join(' | '));
        }
        doc.moveDown(0.4);
      }

      // Line Items
      const items = Array.isArray(ctx?.items) ? ctx.items : [];
      if (items.length) {
        doc.fontSize(isThermal ? 8 : 10).font('Helvetica-Bold').text('Items');
        doc.moveDown(0.2);
        doc.fontSize(isThermal ? 7 : 9).font('Helvetica');
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          const name = it.p_name || it.product_name || `Product #${it.product_id}`;
          const qty = it.quantity ?? it.unit_quantity ?? '';
          const amt = it.sub_total ?? it.total ?? it.amount ?? '';
          doc.text(`${i + 1}. ${name}  —  Qty: ${qty}  |  Amount: ${amt}`);
        }
        doc.moveDown(0.5);
      }

      // Document Summary / Fields
      const docObj = ctx?.doc || {};
      const entries = Object.entries(docObj).filter(([k, v]) => !['created_at', 'updated_at'].includes(k) && v !== null && v !== undefined && v !== '');
      if (entries.length) {
        doc.fontSize(isThermal ? 8 : 10).font('Helvetica-Bold').text('Summary');
        doc.moveDown(0.2);
        doc.fontSize(isThermal ? 7 : 9).font('Helvetica');
        for (const [k, v] of entries) {
          const val = typeof v === 'object' ? JSON.stringify(v) : String(v);
          doc.text(`${k.replace(/_/g, ' ')}: ${val}`);
        }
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
        doc.fontSize(9).font('Helvetica').fillColor('#444444').text(String(m));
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
        doc.fontSize(8).font('Helvetica');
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
        doc.fontSize(8).font('Helvetica-Oblique').fillColor('#555555').text(String(note));
      }
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

module.exports = { buildSharePdfBuffer, buildReportPdfBuffer };

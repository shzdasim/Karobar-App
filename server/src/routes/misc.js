// Misc operations — port of DocumentHistoryController, DocumentShareController,
// CubeAssistantController, and the customer whole-sale-prices closures in
// routes/api.php.
//
// The mailer, WhatsApp client (local Baileys agent + Cloud API fallback)
// and Cube AI service ARE wired in here (see services/mailer.js,
// services/whatsappAgent.js, services/cubeAi.js). /share/pdf returns a
// print-friendly HTML page for the requested document when ?format=html
// (no PDF library in this backend) and a pdfkit PDF otherwise.
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, todayStr } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { sendMail } = require('../services/mailer');
const { sendWhatsAppMessage } = require('../services/whatsappAgent');
const { askCube, executeCubeTask, getCubeConfig, callProvider } = require('../services/cubeAi');
const { searchFormulationEverywhere } = require('../services/formulationSearch');
const { buildSharePdfBuffer } = require('../services/pdfGenerator');

const router = express.Router();
router.use(authMiddleware);

const SUPPORTED_TYPES = [
  'sale_invoice', 'delivery_challan', 'quotation', 'customer_ledger', 'supplier_ledger',
  'payment', 'purchase_order', 'purchase_invoice', 'sale_return', 'purchase_return',
  'stock_disposal', 'cash_drawer_session', 'stocktake_session', 'regular_refill_reminder',
];
const SUPPORTED_PAPER_SIZES = ['a4', 'thermal'];
const SUPPORTED_PDF_DESIGNS = ['standard', 'minimal', 'detailed', 'compact', 'bold', 'barcode'];

// Laravel stores the FQCN in document_histories.entity_type; accept short
// names too. Maps to the Node table holding the entity.
const ENTITY_TYPES = {
  sale_invoice: { table: 'sale_invoices', label: 'Sale Invoice' },
  saleinvoice: { table: 'sale_invoices', label: 'Sale Invoice' },
  sale: { table: 'sale_invoices', label: 'Sale Invoice' },
  purchase_invoice: { table: 'purchase_invoices', label: 'Purchase Invoice' },
  purchaseinvoice: { table: 'purchase_invoices', label: 'Purchase Invoice' },
  purchase: { table: 'purchase_invoices', label: 'Purchase Invoice' },
  stock_adjustment: { table: 'stock_adjustments', label: 'Stock Adjustment' },
  stockadjustment: { table: 'stock_adjustments', label: 'Stock Adjustment' },
  payment: { table: 'payments', label: 'Payment' },
  sale_return: { table: 'sale_returns', label: 'Sale Return' },
  salereturn: { table: 'sale_returns', label: 'Sale Return' },
  purchase_return: { table: 'purchase_returns', label: 'Purchase Return' },
  purchasereturn: { table: 'purchase_returns', label: 'Purchase Return' },
  stock_disposal: { table: 'stock_disposals', label: 'Stock Disposal' },
  stockdisposal: { table: 'stock_disposals', label: 'Stock Disposal' },
  stocktake_session: { table: 'stocktake_sessions', label: 'Stocktake Session' },
  stocktakesession: { table: 'stocktake_sessions', label: 'Stocktake Session' },
  stocktake: { table: 'stocktake_sessions', label: 'Stocktake Session' },
};
const FQCN_TO_SHORT = {
  'app\\models\\saleinvoice': 'sale_invoice',
  'app\\models\\purchaseinvoice': 'purchase_invoice',
  'app\\models\\stockadjustment': 'stock_adjustment',
  'app\\models\\payment': 'payment',
  'app\\models\\salereturn': 'sale_return',
  'app\\models\\purchasereturn': 'purchase_return',
  'app\\models\\stockdisposal': 'stock_disposal',
  'app\\models\\stocktakesession': 'stocktake_session',
};

function resolveEntityType(input) {
  if (!input) return null;
  const key = String(input).trim().toLowerCase();
  if (ENTITY_TYPES[key]) return key;
  if (FQCN_TO_SHORT[key]) return FQCN_TO_SHORT[key];
  return null;
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ---------- Document histories ----------
// GET /api/document-histories
router.get('/document-histories', requirePerm('setting.view', 'user.view'), async (req, res, next) => {
  try {
    if (req.query.entity_type && req.query.entity_id) {
      const type = resolveEntityType(req.query.entity_type);
      if (!type) return res.status(400).json({ message: 'Invalid entity type' });
      const table = ENTITY_TYPES[type].table;
      const [entity] = await pool.query(`SELECT id FROM ${table} WHERE id = ? LIMIT 1`, [req.query.entity_id]);
      if (!entity.length) return res.status(404).json({ message: 'Not found' });
      const [rows] = await pool.query(
        `SELECT h.*, u.id AS u_id, u.name AS u_name, u.email AS u_email
         FROM document_histories h LEFT JOIN users u ON u.id = h.user_id
         WHERE (h.entity_type = ? OR h.entity_type = ?) AND h.entity_id = ?
         ORDER BY h.created_at DESC, h.id DESC`,
        [type, `App\\Models\\${type.split('_').map((w) => w[0].toUpperCase() + w.slice(1)).join('')}`, req.query.entity_id]);
      return res.json({
        entity_type: type,
        entity_id: Number(req.query.entity_id),
        histories: serialize(rows.map((h) => ({
          ...h,
          user: h.u_id ? { id: h.u_id, name: h.u_name, email: h.u_email } : null,
          before_payload: parseJson(h.before_payload),
          after_payload: parseJson(h.after_payload),
          diff: parseJson(h.diff),
          u_id: undefined, u_name: undefined, u_email: undefined,
        }))),
      });
    }
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const where = [];
    const params = [];
    if (req.query.entity_type) {
      const type = resolveEntityType(req.query.entity_type);
      if (type) { where.push('h.entity_type IN (?, ?)'); params.push(type, `App\\Models\\${type.split('_').map((w) => w[0].toUpperCase() + w.slice(1)).join('')}`); }
    }
    if (req.query.action) { where.push('h.action = ?'); params.push(req.query.action); }
    if (req.query.user_id) { where.push('h.user_id = ?'); params.push(req.query.user_id); }
    if (req.query.search) {
      const s = `%${String(req.query.search).trim()}%`;
      where.push('(h.reason LIKE ? OR h.entity_id LIKE ?)');
      params.push(s, s);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM document_histories h${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT h.*, u.id AS u_id, u.name AS u_name, u.email AS u_email
       FROM document_histories h LEFT JOIN users u ON u.id = h.user_id
       ${whereSql} ORDER BY h.created_at DESC, h.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    const items = rows.map((h) => ({
      ...h,
      user: h.u_id ? { id: h.u_id, name: h.u_name, email: h.u_email } : null,
      before_payload: parseJson(h.before_payload),
      after_payload: parseJson(h.after_payload),
      diff: parseJson(h.diff),
      u_id: undefined, u_name: undefined, u_email: undefined,
    }));
    const payload = paginate(req, Number(cnt.n), items, perPage, page);
    res.json({
      histories: payload.data,
      data: payload.data,
      total: Number(cnt.n),
      current_page: page,
      last_page: payload.last_page,
    });
  } catch (e) { next(e); }
});

function parseJson(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return v; }
}

// ---------- Document sharing ----------
function validateShareParams(body, { requireEmail, requireMessage, requirePhone } = {}) {
  const errors = {};
  if (!SUPPORTED_TYPES.includes(body.type)) errors.type = ['The selected type is invalid.'];
  if (body.size && !SUPPORTED_PAPER_SIZES.includes(body.size)) errors.size = ['The selected size is invalid.'];
  if (body.template && !SUPPORTED_PDF_DESIGNS.includes(body.template)) errors.template = ['The selected template is invalid.'];
  if (requireEmail) {
    if (!body.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.email)) || String(body.email).length > 150) {
      errors.email = ['The email must be a valid email address.'];
    }
    if (!body.subject || String(body.subject).trim() === '' || String(body.subject).length > 255) errors.subject = ['The subject field is required.'];
  }
  if (requireMessage) {
    if (!body.message || String(body.message).trim() === '' || String(body.message).length > 5000) {
      errors.message = ['The message field is required and must not be greater than 5000 characters.'];
    }
  }
  if (requirePhone && body.phone && String(body.phone).length > 50) errors.phone = ['The phone must not be greater than 50 characters.'];
  return errors;
}

async function resolveShareContext(type, params) {
  const [settings] = await pool.query('SELECT * FROM settings ORDER BY id LIMIT 1');
  const store = settings[0] || {};
  const ctx = {
    title: type.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    filename: `${type}-${params.id || 'document'}.pdf`,
    party_type: null, party_id: null,
    recipient_name: '', recipient_phone: '', recipient_email: '',
    doc: null, items: [],
  };
  const id = params.id ? Number(params.id) : null;
  const loadParty = async (partyType, partyId) => {
    const table = partyType === 'customer' ? 'customers' : 'suppliers';
    const [rows] = await pool.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`, [partyId]);
    if (rows.length) {
      ctx.party_type = partyType;
      ctx.party_id = partyId;
      ctx.recipient_name = rows[0].name || '';
      ctx.recipient_phone = rows[0].phone || '';
      ctx.recipient_email = rows[0].email || '';
    }
  };
  if (type === 'sale_invoice' || type === 'delivery_challan') {
    if (id) {
      const [rows] = await pool.query(
        `SELECT si.*, c.name AS c_name, c.phone AS c_phone, c.email AS c_email
         FROM sale_invoices si LEFT JOIN customers c ON c.id = si.customer_id WHERE si.id = ? LIMIT 1`, [id]);
      if (rows.length) {
        ctx.doc = rows[0];
        ctx.title = type === 'delivery_challan' ? 'Delivery Challan' : `Sale Invoice ${rows[0].posted_number || ''}`.trim();
        ctx.filename = `${type}-${rows[0].posted_number || id}.pdf`;
        ctx.party_type = 'customer'; ctx.party_id = rows[0].customer_id;
        ctx.recipient_name = rows[0].c_name || rows[0].walk_in_customer_name || 'Walk-in Customer';
        ctx.recipient_phone = rows[0].c_phone || '';
        ctx.recipient_email = rows[0].c_email || '';
        const [items] = await pool.query(
          `SELECT ii.*, p.name AS p_name FROM sale_invoice_items ii LEFT JOIN products p ON p.id = ii.product_id
           WHERE ii.sale_invoice_id = ? ORDER BY ii.id`, [id]);
        ctx.items = items;
      }
    }
  } else if (type === 'purchase_invoice') {
    if (id) {
      const [rows] = await pool.query(
        `SELECT pi.*, s.name AS s_name, s.phone AS s_phone, s.email AS s_email
         FROM purchase_invoices pi LEFT JOIN suppliers s ON s.id = pi.supplier_id WHERE pi.id = ? LIMIT 1`, [id]);
      if (rows.length) {
        ctx.doc = rows[0];
        ctx.title = `Purchase Invoice ${rows[0].posted_number || ''}`.trim();
        ctx.filename = `purchase-invoice-${rows[0].posted_number || id}.pdf`;
        ctx.party_type = 'supplier'; ctx.party_id = rows[0].supplier_id;
        ctx.recipient_name = rows[0].s_name || '';
        ctx.recipient_phone = rows[0].s_phone || '';
        ctx.recipient_email = rows[0].s_email || '';
        const [items] = await pool.query(
          `SELECT ii.*, p.name AS p_name FROM purchase_invoice_items ii LEFT JOIN products p ON p.id = ii.product_id
           WHERE ii.purchase_invoice_id = ? ORDER BY ii.id`, [id]);
        ctx.items = items;
      }
    }
  } else if (type === 'payment') {
    if (id) {
      const [rows] = await pool.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [id]);
      if (rows.length) {
        ctx.doc = rows[0];
        ctx.title = `Payment ${rows[0].payment_number || ''}`.trim();
        await loadParty(rows[0].party_type, rows[0].party_id);
      }
    }
  } else if (type === 'quotation') {
    if (id) {
      const [rows] = await pool.query('SELECT * FROM invoice_drafts WHERE id = ? LIMIT 1', [id]);
      if (rows.length) ctx.doc = rows[0];
    }
  } else if (type === 'customer_ledger') {
    if (params.customer_id) await loadParty('customer', params.customer_id);
    ctx.title = 'Customer Ledger';
  } else if (type === 'supplier_ledger') {
    if (params.supplier_id) await loadParty('supplier', params.supplier_id);
    ctx.title = 'Supplier Ledger';
  } else if (type === 'stock_disposal') {
    if (id) {
      const [rows] = await pool.query('SELECT * FROM stock_disposals WHERE id = ? LIMIT 1', [id]);
      if (rows.length) { ctx.doc = rows[0]; ctx.title = `Stock Disposal ${rows[0].disposal_number}`; }
    }
  } else if (type === 'cash_drawer_session') {
    if (id) {
      const [rows] = await pool.query('SELECT * FROM cash_drawer_sessions WHERE id = ? LIMIT 1', [id]);
      if (rows.length) { ctx.doc = rows[0]; ctx.title = `Cash Drawer Session #${id}`; }
    }
  } else if (type === 'stocktake_session') {
    if (id) {
      const [rows] = await pool.query('SELECT * FROM stocktake_sessions WHERE id = ? LIMIT 1', [id]);
      if (rows.length) { ctx.doc = rows[0]; ctx.title = `Stocktake ${rows[0].reference_no}`; }
    }
  } else if (type === 'regular_refill_reminder') {
    const cid = params.customer_id || id;
    if (cid) await loadParty('customer', cid);
    ctx.title = 'Refill Reminder';
  }
  ctx.store_name = store.store_name || 'Karobar App Store';
  ctx.currency_symbol = store.currency_symbol || 'Rs.';
  return ctx;
}

async function assertShareDocExists(type, params) {
  // Mirrors DocumentShareController::authorizeDocumentAccess existence checks.
  const id = params.id ? Number(params.id) : null;
  const tableFor = {
    sale_invoice: 'sale_invoices', delivery_challan: 'sale_invoices',
    quotation: 'invoice_drafts', payment: 'payments',
    purchase_invoice: 'purchase_invoices', stock_disposal: 'stock_disposals',
    cash_drawer_session: 'cash_drawer_sessions', stocktake_session: 'stocktake_sessions',
  };
  if (tableFor[type] && id) {
    const [rows] = await pool.query(`SELECT id FROM ${tableFor[type]} WHERE id = ? LIMIT 1`, [id]);
    if (!rows.length) return false;
  }
  if ((type === 'customer_ledger' || type === 'regular_refill_reminder') && params.customer_id) {
    const [rows] = await pool.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [params.customer_id]);
    if (!rows.length) return false;
  }
  if (type === 'supplier_ledger' && params.supplier_id) {
    const [rows] = await pool.query('SELECT id FROM suppliers WHERE id = ? LIMIT 1', [params.supplier_id]);
    if (!rows.length) return false;
  }
  return true;
}

// WhatsApp share flags come from the real settings row (Phase 1 cleanup:
// these used to be hardcoded `whatsapp_api_configured: false` +
// `whatsapp_provider: 'whapi_cloud'` even though the local agent exists).
// `wa` = { enabled, provider, country_code } from getShareWhatsappSettings().
async function getShareWhatsappSettings() {
  try {
    const [rows] = await pool.query(
      'SELECT whatsapp_enabled, whatsapp_provider, whatsapp_default_country_code FROM settings WHERE id = 1 LIMIT 1',
    );
    const s = rows?.[0] || {};
    return {
      enabled: Number(s.whatsapp_enabled) === 1,
      provider: String(s.whatsapp_provider || 'local_agent'),
      country_code: String(s.whatsapp_default_country_code || '92'),
    };
  } catch {
    return { enabled: false, provider: 'local_agent', country_code: '92' };
  }
}

function shareMetadata(type, params, ctx, wa = {}) {
  const paperSize = SUPPORTED_PAPER_SIZES.includes(params.size) ? params.size : 'a4';
  const design = SUPPORTED_PDF_DESIGNS.includes(params.template) ? params.template : 'standard';
  const phone = String(ctx.recipient_phone || '').replace(/\D/g, '');
  const normalizedPhone = phone.startsWith('92') ? phone : (phone.startsWith('0') ? `92${phone.slice(1)}` : phone);
  const whatsappText = `${ctx.title} from ${ctx.store_name}${ctx.recipient_name ? ` for ${ctx.recipient_name}` : ''}.`;
  const emailSubject = `${ctx.title} — ${ctx.store_name}`;
  const emailBody = `Dear ${ctx.recipient_name || 'Customer'},\n\nPlease find attached your ${ctx.title.toLowerCase()} from ${ctx.store_name}.\n\nThank you.`;
  const templates = [
    { id: 'standard', name: 'Standard Corporate', desc: 'Classic navy header with structured borders' },
    { id: 'minimal', name: 'Minimal Clean', desc: 'Light borders and airy ink-saving layout' },
    { id: 'detailed', name: 'Executive Detailed', desc: 'Royal blue theme with product codes & full breakdown' },
    { id: 'compact', name: 'Compact High-Density', desc: 'Condensed spacing to fit maximum items per page' },
    { id: 'bold', name: 'Bold Modern', desc: 'High-contrast emerald header banner' },
    { id: 'barcode', name: 'Barcode & SKU', desc: 'Includes SKU/barcode column and reference strip' },
  ];
  return {
    type,
    document_title: ctx.title,
    filename: ctx.filename,
    paper_size: paperSize,
    paper_size_label: paperSize === 'thermal' ? 'Thermal (58mm × 80mm)' : 'A4 Size',
    pdf_template: design,
    pdf_template_label: (templates.find((t) => t.id === design) || {}).name || design,
    show_logo: params.show_logo !== undefined ? Boolean(params.show_logo) : true,
    has_logo: false,
    logo_url: null,
    available_pdf_templates: templates,
    party_type: ctx.party_type,
    party_id: ctx.party_id,
    recipient_name: ctx.recipient_name,
    recipient_phone: ctx.recipient_phone,
    normalized_phone: normalizedPhone,
    recipient_email: ctx.recipient_email,
    whatsapp_text: whatsappText,
    whatsapp_text_en: whatsappText,
    whatsapp_text_ur: whatsappText,
    whatsapp_url: normalizedPhone ? `https://wa.me/${normalizedPhone}?text=${encodeURIComponent(whatsappText)}` : `https://wa.me/?text=${encodeURIComponent(whatsappText)}`,
    whatsapp_url_ur: normalizedPhone ? `https://wa.me/${normalizedPhone}?text=${encodeURIComponent(whatsappText)}` : `https://wa.me/?text=${encodeURIComponent(whatsappText)}`,
    whatsapp_api_configured: Boolean(wa.enabled && wa.provider),
    whatsapp_provider: wa.provider || 'local_agent',
    whatsapp_default_country_code: wa.country_code || '92',
    email_subject: emailSubject,
    email_subject_en: emailSubject,
    email_subject_ur: emailSubject,
    email_body: emailBody,
    email_body_en: emailBody,
    email_body_ur: emailBody,
  };
}

// GET /api/share/metadata
router.get('/share/metadata', async (req, res, next) => {
  try {
    const params = {
      type: req.query.type, id: req.query.id, customer_id: req.query.customer_id,
      supplier_id: req.query.supplier_id, from: req.query.from, to: req.query.to,
      size: req.query.size, template: req.query.template,
      show_logo: req.query.show_logo === 'true' || req.query.show_logo === '1',
    };
    const errors = validateShareParams(params);
    if (Object.keys(errors).length) return validationError(res, errors);
    if (!(await assertShareDocExists(params.type, params))) return res.status(404).json({ message: 'Not found' });
    const ctx = await resolveShareContext(params.type, params);
    const wa = await getShareWhatsappSettings();
    res.json(serialize(shareMetadata(params.type, params, ctx, wa)));
  } catch (e) { next(e); }
});

// GET /api/share/pdf — binary PDF via pdfkit (or print-friendly HTML if ?format=html).
router.get('/share/pdf', async (req, res, next) => {
  try {
    const params = {
      type: req.query.type, id: req.query.id, customer_id: req.query.customer_id,
      supplier_id: req.query.supplier_id, from: req.query.from, to: req.query.to,
      size: req.query.size, template: req.query.template,
      show_logo: req.query.show_logo === 'true' || req.query.show_logo === '1',
    };
    const errors = validateShareParams(params);
    if (Object.keys(errors).length) return validationError(res, errors);
    if (!(await assertShareDocExists(params.type, params))) return res.status(404).json({ message: 'Not found' });
    const ctx = await resolveShareContext(params.type, params);
    const wa = await getShareWhatsappSettings();
    const meta = shareMetadata(params.type, params, ctx, wa);
    if (String(req.query.format || '').toLowerCase() === 'html') {
      const doc = ctx.doc || {};
      const rows = Object.entries(doc)
        .filter(([k]) => !['created_at', 'updated_at'].includes(k))
        .map(([k, v]) => `<tr><th>${esc(k.replace(/_/g, ' '))}</th><td>${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</td></tr>`).join('');
      const itemRows = (ctx.items || []).map((it) => {
        const name = it.p_name || it.product_name || `Product #${it.product_id}`;
        const qty = it.quantity ?? it.unit_quantity ?? '';
        const amount = it.sub_total ?? it.total ?? it.amount ?? '';
        return `<tr><td>${esc(name)}</td><td>${esc(qty)}</td><td>${esc(amount)}</td></tr>`;
      }).join('');
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(meta.document_title)}</title>
<style>body{font-family:Arial,sans-serif;margin:40px;color:#111}h1{font-size:22px;border-bottom:2px solid #111;padding-bottom:8px}
table{border-collapse:collapse;width:100%;margin-top:16px}th,td{border:1px solid #ccc;padding:6px 8px;text-align:left;font-size:14px}
th{background:#f2f2f2}.meta{color:#555;font-size:13px}</style></head><body>
<h1>${esc(meta.document_title)}</h1>
<p class="meta">${esc(meta.filename)} &middot; ${esc(ctx.store_name)} &middot; ${esc(todayStr())} &middot; Paper: ${esc(meta.paper_size_label)} &middot; Template: ${esc(meta.pdf_template_label)}</p>
${ctx.recipient_name ? `<p><strong>Party:</strong> ${esc(ctx.recipient_name)}${ctx.recipient_phone ? ` &middot; ${esc(ctx.recipient_phone)}` : ''}${ctx.recipient_email ? ` &middot; ${esc(ctx.recipient_email)}` : ''}</p>` : ''}
${itemRows ? `<table><thead><tr><th>Item</th><th>Qty</th><th>Amount</th></tr></thead><tbody>${itemRows}</tbody></table>` : ''}
${rows ? `<table>${rows}</table>` : '<p>No further details recorded for this document.</p>'}
</body></html>`;
      res.setHeader('Content-Type', 'text/html; charset=UTF-8');
      res.setHeader('Content-Disposition', `inline; filename="${meta.filename.replace(/\.pdf$/, '.html')}"`);
      return res.send(html);
    }
    const pdfBuf = await buildSharePdfBuffer(meta, ctx);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${meta.filename}"`);
    res.send(pdfBuf);
  } catch (e) { next(e); }
});

// POST /api/share/email
router.post('/share/email', async (req, res, next) => {
  try {
    const errors = validateShareParams(req.body || {}, { requireEmail: true, requireMessage: true });
    if (Object.keys(errors).length) return validationError(res, errors);
    if (!(await assertShareDocExists(req.body.type, req.body))) return res.status(404).json({ message: 'Not found' });
    const ctx = await resolveShareContext(req.body.type, req.body);
    const meta = shareMetadata(req.body.type, req.body, ctx);
    const pdfBuf = await buildSharePdfBuffer(meta, ctx);
    const subject = String(req.body.subject || meta.document_title || `${req.body.type} #${req.body.id || ''}`).trim();
    const message = String(req.body.message || '');
    await sendMail({
      to: String(req.body.email).trim(),
      subject,
      text: message,
      attachments: [{ filename: meta.filename, content: pdfBuf, contentType: 'application/pdf' }],
    });
    res.json({
      status: 'sent',
      ok: true,
      message: 'Email sent successfully with PDF attachment.',
      delivery_mode: 'smtp',
      filename: meta.filename,
    });
  } catch (e) {
    if (e.status === 422) {
      return res.status(422).json({ status: 'not_configured', ok: false, message: e.message });
    }
    next(e);
  }
});

// POST /api/share/whatsapp
router.post('/share/whatsapp', async (req, res, next) => {
  try {
    const errors = validateShareParams(req.body || {}, { requireMessage: true, requirePhone: true });
    if (Object.keys(errors).length) return validationError(res, errors);
    if (!(await assertShareDocExists(req.body.type, req.body))) return res.status(404).json({ message: 'Not found' });
    const ctx = await resolveShareContext(req.body.type, req.body);
    const meta = shareMetadata(req.body.type, req.body, ctx);
    const pdfBuf = await buildSharePdfBuffer(meta, ctx);
    const result = await sendWhatsAppMessage({
      phone: req.body.phone,
      message: String(req.body.message),
      filename: meta.filename,
      documentBase64: pdfBuf.toString('base64'),
    });
    res.json(result);
  } catch (e) {
    if (e.status === 422) return res.status(422).json({ status: 'error', ok: false, message: e.message });
    next(e);
  }
});

// ---------- Cube assistant ----------
// POST /api/cube/ask
router.post('/cube/ask', async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = {};
    if (!body.question || String(body.question).trim() === '' || String(body.question).length > 2000) {
      errors.question = ['The question field is required and must not be greater than 2000 characters.'];
    }
    if (body.language && !['en', 'ur', 'both'].includes(body.language)) errors.language = ['The selected language is invalid.'];
    for (const f of ['provider', 'model', 'api_key', 'navigation_url', 'action_id', 'selector']) {
      if (body[f] !== undefined) errors[f] = [`The ${f} field is prohibited.`];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    const out = await askCube(body, req.user);
    res.json(out);
  } catch (e) {
    if (e.status) return res.status(e.status).json({ ok: false, status: 'error', message: e.message });
    next(e);
  }
});

// POST /api/cube/execute-task
router.post('/cube/execute-task', async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = {};
    if (!body.task_type || String(body.task_type).trim() === '' || String(body.task_type).length > 80) {
      errors.task_type = ['The task type field is required.'];
    }
    if (body.batch_size !== undefined && (!Number.isInteger(Number(body.batch_size)) || Number(body.batch_size) < 1 || Number(body.batch_size) > 30)) {
      errors.batch_size = ['The batch size must be between 1 and 30.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    const out = await executeCubeTask(req.user, body);
    res.status(out.status === 'forbidden' ? 403 : 200).json(out);
  } catch (e) { next(e); }
});

// POST /api/cube/formulation-search — double-verified software + online formulation finder
router.post('/cube/formulation-search', requirePerm('product.view'), async (req, res, next) => {
  try {
    const query = String((req.body || {}).formulation || (req.body || {}).query || '').trim();
    if (!query || query.length > 200) {
      return res.status(422).json({ message: 'Please enter a valid formulation (1-200 characters).' });
    }
    const cfg = await getCubeConfig().catch(() => null);
    const result = await searchFormulationEverywhere(query, {
      callAiFn: cfg && (cfg.groqKey || cfg.geminiKey) ? callProvider : null,
      aiConfig: cfg,
    });
    res.json({ ok: true, ...result });
  } catch (e) { next(e); }
});

// ---------- Customer whole-sale prices ----------
// GET /api/customers/:id/whole-sale-prices
router.get('/customers/:id/whole-sale-prices',
  requirePerm('customer.view', 'sale-invoice.create'), async (req, res, next) => {
    try {
      const [cust] = await pool.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [req.params.id]);
      if (!cust.length) return res.status(404).json({ message: 'Not found' });
      const [rows] = await pool.query(
        `SELECT w.*, p.id AS p_id, p.name AS p_name, p.product_code AS p_code, p.pack_size AS p_pack,
                p.whole_sale_pack_price AS p_wspp, p.whole_sale_unit_price AS p_wsup,
                p.unit_sale_price AS p_usp, p.pack_sale_price AS p_psp
         FROM customer_whole_sale_prices w LEFT JOIN products p ON p.id = w.product_id
         WHERE w.customer_id = ? ORDER BY w.id DESC`, [req.params.id]);
      res.json(serialize(rows.map((r) => ({
        ...r,
        product: r.p_id ? {
          id: r.p_id, name: r.p_name, product_code: r.p_code, pack_size: r.p_pack,
          whole_sale_pack_price: r.p_wspp, whole_sale_unit_price: r.p_wsup,
          unit_sale_price: r.p_usp, pack_sale_price: r.p_psp,
        } : null,
        p_id: undefined, p_name: undefined, p_code: undefined, p_pack: undefined,
        p_wspp: undefined, p_wsup: undefined, p_usp: undefined, p_psp: undefined,
      }))));
    } catch (e) { next(e); }
  });

// POST /api/customers/:id/whole-sale-prices
router.post('/customers/:id/whole-sale-prices',
  requirePerm('customer.update', 'customer.create'), async (req, res, next) => {
    try {
      const [cust] = await pool.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [req.params.id]);
      if (!cust.length) return res.status(404).json({ message: 'Not found' });
      const data = req.body || {};
      const errors = {};
      if (!data.product_id) errors.product_id = ['The product id field is required.'];
      if (data.pack_price === undefined || data.pack_price === null || data.pack_price === ''
        || Number.isNaN(Number(data.pack_price)) || Number(data.pack_price) < 0) {
        errors.pack_price = ['The pack price field is required and must be at least 0.'];
      }
      if (Object.keys(errors).length) return validationError(res, errors);
      const [prod] = await pool.query('SELECT id FROM products WHERE id = ? LIMIT 1', [data.product_id]);
      if (!prod.length) return res.status(404).json({ message: 'Not found' });
      const packPrice = r2(Number(data.pack_price));
      const [existing] = await pool.query(
        'SELECT id FROM customer_whole_sale_prices WHERE customer_id = ? AND product_id = ? LIMIT 1',
        [req.params.id, data.product_id]);
      let priceId;
      if (existing.length) {
        await pool.query('UPDATE customer_whole_sale_prices SET pack_price = ? WHERE id = ?', [packPrice, existing[0].id]);
        priceId = existing[0].id;
      } else {
        const [ins] = await pool.query(
          'INSERT INTO customer_whole_sale_prices (customer_id, product_id, pack_price) VALUES (?, ?, ?)',
          [req.params.id, data.product_id, packPrice]);
        priceId = ins.insertId;
      }
      const [rows] = await pool.query(
        `SELECT w.*, p.id AS p_id, p.name AS p_name, p.product_code AS p_code, p.pack_size AS p_pack,
                p.whole_sale_pack_price AS p_wspp, p.whole_sale_unit_price AS p_wsup,
                p.unit_sale_price AS p_usp, p.pack_sale_price AS p_psp
         FROM customer_whole_sale_prices w LEFT JOIN products p ON p.id = w.product_id
         WHERE w.id = ? LIMIT 1`, [priceId]);
      const r = rows[0];
      const out = {
        ...r,
        product: r.p_id ? {
          id: r.p_id, name: r.p_name, product_code: r.p_code, pack_size: r.p_pack,
          whole_sale_pack_price: r.p_wspp, whole_sale_unit_price: r.p_wsup,
          unit_sale_price: r.p_usp, pack_sale_price: r.p_psp,
        } : null,
      };
      for (const k of ['p_id', 'p_name', 'p_code', 'p_pack', 'p_wspp', 'p_wsup', 'p_usp', 'p_psp']) delete out[k];
      res.status(201).json(serialize(out));
    } catch (e) { next(e); }
  });

// DELETE /api/customers/:id/whole-sale-prices/:priceId
router.delete('/customers/:id/whole-sale-prices/:priceId',
  requirePerm('customer.update', 'customer.delete'), async (req, res, next) => {
    try {
      const [rows] = await pool.query(
        'SELECT id FROM customer_whole_sale_prices WHERE customer_id = ? AND id = ? LIMIT 1',
        [req.params.id, req.params.priceId]);
      if (!rows.length) return res.status(404).json({ message: 'Not found' });
      await pool.query('DELETE FROM customer_whole_sale_prices WHERE id = ?', [rows[0].id]);
      res.json({ message: 'Custom wholesale price removed' });
    } catch (e) { next(e); }
  });

function r2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

module.exports = router;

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
const { signedStorageUrl, signedUrl, requireSignedOrBearer } = require('../services/signedUrls');
const { sendMail } = require('../services/mailer');
const { sendWhatsAppMessage, getStatus: getWhatsAppAgentStatus } = require('../services/whatsappAgent');
const { askCube, executeCubeTask, getCubeConfig, callProvider } = require('../services/cubeAi');
const { searchFormulationEverywhere } = require('../services/formulationSearch');
const { buildSharePdfBuffer } = require('../services/pdfGenerator');
const { filterZeroTotalsRows } = require('../services/printTotals');
const { hasArabic, normalizeArabicText } = require('../services/invoicePrintExtras');
const { getCachedSettings } = require('../services/settingsCache');
const {
  isCustomTemplateId, findCustomTemplate, parseCustomTemplates,
} = require('../services/printTemplates');

const router = express.Router();

// Generic Settings-template print page (returns, payments, any share
// document type). Registered BEFORE authMiddleware: the signed URL is
// opened by the print iframe/Electron with no bearer header, same
// precedent as saleInvoices GET /:id/print. Template/paper resolve from
// Settings (printer_type + thermal_template/a4_template) unless the
// signed query explicitly overrides them — every print entry point must
// follow the Settings-selected template, never a hardcoded default.
function sharePrintScope(query) {
  const parts = ['type', 'id', 'customer_id', 'supplier_id', 'paper', 'template']
    .filter((k) => query[k] !== undefined && query[k] !== '')
    .sort().map((k) => `${k}=${query[k]}`);
  return `share-print:${parts.join('&')}`;
}
router.get('/share/print', requireSignedOrBearer((req) => sharePrintScope(req.query)), async (req, res, next) => {
  try {
    const type = resolveEntityType(req.query.type);
    const params = { type, id: req.query.id, customer_id: req.query.customer_id, supplier_id: req.query.supplier_id };
    if (!SUPPORTED_TYPES.includes(type)) return res.status(404).send('Document type not supported');
    const ctx = await resolveShareContext(type, params);
    if (!ctx.exists) return res.status(404).send('Not found');
    const setting = ctx.setting || {};
    const { resolveOrSend } = require('../services/printResolution');
    const resolvedPrint = resolveOrSend(res, setting, { paper: req.query.paper, template: req.query.template });
    if (!resolvedPrint) return;
    const { paper, template } = resolvedPrint;
    const pd = ctx.printDoc || {};
    const doc = {
      kind: type, title: pd.title || ctx.title, docNo: pd.docNo || String(params.id || ''),
      date: '', partyLabel: pd.partyLabel || '', partyName: pd.partyName || ctx.recipient_name || '',
      partyPhone: pd.partyPhone || '', partyAddress: pd.partyAddress || '',
      statusText: pd.statusText || '', metaRows: pd.meta || [], totalsRows: pd.totals || [],
      items: pd.items || [], remarks: pd.remarks || '', closing: pd.closing || '',
      fbr_invoice_number: pd.fbr_invoice_number || '',
      staffLabel: pd.staffLabel || '', staffName: pd.staffName || '',
      terminalName: pd.terminalName || '', paymentMethod: pd.paymentMethod || '',
      showPay: false,
    };
    const { renderInvoiceHtml } = require('./printPreviews');
    res.type('html').send(renderInvoiceHtml({ doc, setting, template, paper, isSample: false }));
  } catch (e) { next(e); }
});

router.use(authMiddleware);

// GET /api/share/print-url?type=sale_return&id=123 — mint the signed
// Settings-template print URL for any document type.
router.get('/share/print-url', async (req, res, next) => {
  try {
    const type = resolveEntityType(req.query.type);
    if (!SUPPORTED_TYPES.includes(type)) return res.status(422).json({ message: 'Unsupported document type' });
    const params = { type, id: req.query.id, customer_id: req.query.customer_id, supplier_id: req.query.supplier_id };
    if (!(await assertShareDocExists(type, params))) return res.status(404).json({ message: 'Not found' });
    // Explicit template must exist (built-in or saved custom) — fail
    // here, not as a blank print window later.
    if (req.query.template) {
      const tpl = String(req.query.template).trim().toLowerCase();
      if (!SUPPORTED_PDF_DESIGNS.includes(tpl)) {
        const srow = await getCachedSettings(pool);
        if (!isCustomTemplateId(tpl) || !findCustomTemplate(srow || {}, tpl)) {
          return res.status(422).json({ message: `Print template "${tpl}" does not exist.`, errors: { template: ['Template not found.'] } });
        }
      }
    }
    // Render-time resolution: mint carries only explicit overrides, so a
    // Settings template change applies to the very next print.
    const q = { type };
    if (req.query.paper) q.paper = String(req.query.paper).toLowerCase();
    if (req.query.template) q.template = String(req.query.template).toLowerCase();
    const paper = q.paper || null; const tpl = q.template || null;
    if (params.id) q.id = params.id;
    if (params.customer_id) q.customer_id = params.customer_id;
    if (params.supplier_id) q.supplier_id = params.supplier_id;
    const qs = new URLSearchParams(q).toString();
    const url = signedUrl(`${req.protocol}://${req.get('host')}/api/share/print?${qs}`, sharePrintScope(q));
    res.json({ url, paper, template: tpl });
  } catch (e) { next(e); }
});

const SUPPORTED_TYPES = [
  'sale_invoice', 'delivery_challan', 'quotation', 'customer_ledger', 'supplier_ledger',
  'payment', 'purchase_order', 'purchase_invoice', 'sale_return', 'purchase_return',
  'stock_disposal', 'cash_drawer_session', 'stocktake_session', 'regular_refill_reminder',
];
const SUPPORTED_PAPER_SIZES = ['a4', 'thermal'];
const SUPPORTED_PDF_DESIGNS = ['standard', 'minimal', 'detailed', 'compact', 'bold', 'barcode', 'classic', 'advanced', 'pharmacy-pro', 'professional-pharmacy', 'bold-counter', 'minimal-eco', 'fbr-framed', 'modern-colour', 'pharmacy-a4', 'spreadsheet-dense', 'letterhead', 'classic-ledger'];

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
  cash_drawer_session: { table: 'cash_drawer_sessions', label: 'Cash Drawer Session' },
  cashdrawersession: { table: 'cash_drawer_sessions', label: 'Cash Drawer Session' },
  regular_refill_reminder: { table: 'customers', label: 'Regular Refill Reminder' },
  delivery_challan: { table: 'sale_invoices', label: 'Delivery Challan' },
  quotation: { table: 'invoice_drafts', label: 'Quotation' },
  customer_ledger: { table: 'customers', label: 'Customer Ledger' },
  supplier_ledger: { table: 'suppliers', label: 'Supplier Ledger' },
  purchase_order: { table: 'purchase_orders', label: 'Purchase Order' },
  setting: { table: 'settings', label: 'Settings' },
  user: { table: 'users', label: 'User' },
  backup: { table: 'backup_logs', label: 'Backup' },
  prescription: { table: 'sale_invoices', label: 'Prescription' },
  product: { table: 'products', label: 'Product' },
  fbr_sync: { table: 'settings', label: 'FBR Sync' },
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

// Urdu share-HTML text needs explicit RTL + Urdu font stack, same as
// printPreviews (SI-057034 footer read as nonsense without it).
const urduAttrs = (v) => (hasArabic(v) ? ' dir="rtl" lang="ur"' : '');
const urduStyle = (v) => (hasArabic(v)
  ? "font-family:'Segoe UI',Tahoma,Arial,sans-serif;line-height:1.55;unicode-bidi:plaintext;" : '');
const urduText = (v) => esc(hasArabic(v) ? normalizeArabicText(v) : v);

// ---------- Document histories ----------
// GET /api/document-histories/verify — hash-chain tamper check.
router.get('/document-histories/verify', requirePerm('setting.view', 'user.view'), async (req, res, next) => {
  try {
    const { verifyChain } = require('../services/documentHistory');
    res.json(await verifyChain());
  } catch (e) { next(e); }
});
// Audit rows are append-only: no update/delete API exists.
router.all('/document-histories/:id', (req, res) => {
  if (req.method === 'GET') return res.status(404).json({ message: 'Not found' });
  return res.status(405).json({ message: 'Audit history is append-only and cannot be edited or deleted.' });
});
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
function validateShareParams(body, { requireEmail, requirePhone } = {}) {
  const errors = {};
  if (!SUPPORTED_TYPES.includes(body.type)) errors.type = ['The selected type is invalid.'];
  if (body.size && !SUPPORTED_PAPER_SIZES.includes(body.size)) errors.size = ['The selected size is invalid.'];
  // Built-in id or a saved custom:<slug> id (existence is checked
  // against settings in shareMetadata, loud 422 when missing).
  if (body.template && !SUPPORTED_PDF_DESIGNS.includes(String(body.template).toLowerCase())
    && !isCustomTemplateId(body.template)) errors.template = ['The selected template is invalid.'];
  if (requireEmail) {
    if (!body.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.email)) || String(body.email).length > 150) {
      errors.email = ['The email must be a valid email address.'];
    }
  }
  // Subject/message are optional: the small share popup sends only the
  // recipient, and the server builds both from Settings/document data.
  // Explicit values (drag-drop caption, refill modal) still win, bounded.
  if (body.subject && String(body.subject).length > 255) {
    errors.subject = ['The subject must not be greater than 255 characters.'];
  }
  if (body.message && String(body.message).length > 5000) {
    errors.message = ['The message must not be greater than 5000 characters.'];
  }
  if (requirePhone) {
    if (!body.phone || String(body.phone).trim() === '') {
      errors.phone = ['The phone field is required.'];
    } else if (String(body.phone).length > 50) {
      errors.phone = ['The phone must not be greater than 50 characters.'];
    }
  }
  return errors;
}

// Normalized print document for share PDFs. Shape mirrors the HTML
// template renderer's doc (routes/printPreviews.js) so the PDF and the
// printed page carry the same human-labelled fields — never raw rows.
function fmtMoney(sym, n) {
  return `${sym} ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
const dateOnly = (v) => (v ? String(v).slice(0, 10) : '');
const num = (v) => Number(v || 0);

async function resolveShareContext(type, params) {
  // Cached settings row (invalidated on every Settings save): share /
  // print / WhatsApp-send all resolve through here on the hot path.
  const store = await getCachedSettings(pool);
  const sym = store.currency_symbol || 'Rs.';
  const ctx = {
    type,
    title: type.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    filename: `${type}-${params.id || 'document'}.pdf`,
    party_type: null, party_id: null,
    recipient_name: '', recipient_phone: '', recipient_email: '',
    doc: null, items: [], printDoc: null, setting: store,
    // False when the caller named a document/party that does not
    // exist — routes 404 from this instead of a separate existence
    // query before resolving (one less round-trip per share).
    exists: true,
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
      ctx.party = rows[0];
    }
    return rows[0] || {};
  };
  const productItems = async (table, fk, docId, map) => {
    const [items] = await pool.query(
      `SELECT ii.*, p.name AS p_name, p.product_code AS p_code, p.barcode AS p_barcode, p.default_dosage AS p_dosage
       FROM ${table} ii LEFT JOIN products p ON p.id = ii.product_id
       WHERE ii.${fk} = ? ORDER BY ii.id`, [docId]);
    ctx.items = items;
    return items.map(map);
  };

  if (type === 'sale_invoice' || type === 'delivery_challan') {
    if (id) {
      const [rows] = await pool.query(
        `SELECT si.*, c.name AS c_name, c.phone AS c_phone, c.email AS c_email, c.address AS c_address
         FROM sale_invoices si LEFT JOIN customers c ON c.id = si.customer_id WHERE si.id = ? LIMIT 1`, [id]);
      if (!rows.length) ctx.exists = false;
      if (rows.length) {
        const inv = rows[0];
        ctx.doc = inv;
        ctx.title = type === 'delivery_challan' ? 'Delivery Challan' : `Sale Invoice ${inv.posted_number || ''}`.trim();
        ctx.filename = `${type}-${inv.posted_number || id}.pdf`;
        ctx.party_type = 'customer'; ctx.party_id = inv.customer_id;
        ctx.recipient_name = inv.c_name || inv.walk_in_customer_name || inv.patient_name || 'Walk-in Customer';
        ctx.recipient_phone = inv.c_phone || '';
        ctx.recipient_email = inv.c_email || '';
        // Items, loyalty balance and customer net balance are
        // independent reads — run them together, not serially.
        // Loyalty: absent column on an unmigrated DB omits the line.
        const [items, netDue] = await Promise.all([
          productItems('sale_invoice_items', 'sale_invoice_id', id, (it) => ({
            name: it.p_name || 'Item', code: it.p_code || '', barcode: it.p_barcode || it.p_code || '',
            qty: it.quantity, bonus: it.bonus || 0, price: it.price,
            discPct: it.item_discount_percentage == null ? null : num(it.item_discount_percentage), sub: it.sub_total,
            batch: it.batch_number || '', expiry: dateOnly(it.expiry),
            dosage: it.dosage_instruction || it.p_dosage || '',
          })),
          (async () => {
            try {
              const { customerNetBalance } = require('../services/stock');
              return await customerNetBalance(pool, Number(inv.customer_id));
            } catch { return 0; }
          })(),
          (async () => {
            try {
              const [balRows] = await pool.query(
                'SELECT loyalty_points_balance FROM customers WHERE id = ? LIMIT 1', [inv.customer_id]);
              inv.c_loyalty_balance = balRows[0]?.loyalty_points_balance ?? null;
            } catch { inv.c_loyalty_balance = null; }
          })(),
        ]);
        const total = num(inv.total);
        const received = num(inv.total_receive);
        ctx.printDoc = {
          title: type === 'delivery_challan' ? 'DELIVERY CHALLAN' : 'SALE INVOICE',
          docNo: inv.posted_number || String(id),
          channel: inv.sale_type || 'retail',
          partyLabel: 'Customer', partyName: ctx.recipient_name,
          partyPhone: ctx.recipient_phone, partyAddress: inv.c_address || inv.patient_address || '',
          partyLicenceLine: (inv.sale_type === 'wholesale' && Number((ctx.setting || {}).distribution_print_licence_ntn ?? 1) !== 0)
            ? [inv.customer_licence_no ? `Drug Licence No: ${inv.customer_licence_no}` : '',
               inv.customer_ntn ? `NTN: ${inv.customer_ntn}` : ''].filter(Boolean).join(' \u2022 ')
            : '',
          statusText: inv.status === 'reversed' ? 'REVERSED' : '',
          meta: [
            ['Date', dateOnly(inv.date)],
            ['Type', `${inv.invoice_type || 'cash'} / ${inv.sale_type || 'retail'}`],
            ['Payment', inv.payment_method || ''],
            ['Due date', dateOnly(inv.due_date)],
            ['Doctor', inv.doctor_name || ''],
            ['Patient', inv.patient_name && inv.patient_name !== ctx.recipient_name ? inv.patient_name : ''],
            ...(inv.insurance_payer_name ? [['Insurance', inv.insurance_payer_name]] : []),
            ...(inv.insurance_member_no ? [['Member No', inv.insurance_member_no]] : []),
            ...(inv.insurance_pre_auth_no ? [['Pre-auth No', inv.insurance_pre_auth_no]] : []),
            ...(inv.insurance_claim_no ? [['Claim No', inv.insurance_claim_no]] : []),
          ],
          items,
          totals: [
            ['Gross', fmtMoney(sym, inv.gross_amount)],
            ...(num(inv.item_discount) ? [['Item discount', `-${fmtMoney(sym, inv.item_discount)}`]] : []),
            ...(num(inv.discount_amount) ? [['Bill discount', `-${fmtMoney(sym, inv.discount_amount)}`]] : []),
            ...(num(inv.tax_amount) ? [[`Tax${num(inv.tax_percentage) ? ` (${num(inv.tax_percentage)}%)` : ''}`, fmtMoney(sym, inv.tax_amount)]] : []),
            ...(num(inv.advance_tax_amount) ? [[`Advance tax u/s 236H${num(inv.advance_tax_rate) ? ` @${num(inv.advance_tax_rate)}%` : ''}${inv.advance_tax_mode === 'absorb' ? ' (absorbed by seller)' : ''}`, fmtMoney(sym, inv.advance_tax_amount)]] : []),
            ...(num(inv.advance_tax_amount) && inv.advance_tax_cpr_no ? [['CPR No', String(inv.advance_tax_cpr_no)]] : []),
            ['Total', fmtMoney(sym, total), true],
            ...(received ? [['Received', fmtMoney(sym, received)]] : []),
            ...(total - received > 0.004 ? [['Remaining (this bill)', fmtMoney(sym, total - received)]] : []),
            ...(num(inv.loyalty_points_redeemed) ? [
              ['Paid by loyalty points', fmtMoney(sym, inv.loyalty_redeem_amount)],
              ['Points redeemed', String(Math.trunc(num(inv.loyalty_points_redeemed)))],
            ] : []),
            ...(num(inv.loyalty_points_earned)
              ? [['Points earned', String(Math.trunc(num(inv.loyalty_points_earned)))]] : []),
            ...((num(inv.loyalty_points_earned) || num(inv.loyalty_points_redeemed))
              && num(inv.c_loyalty_balance) > 0
              ? [['Points balance', String(Math.trunc(num(inv.c_loyalty_balance)))]] : []),
            // Insurance split (gap #7), only when a policy was billed.
            ...(num(inv.insurance_patient_amount)
              ? [[`Patient co-pay${num(inv.insurance_copay_percent) ? ` (${num(inv.insurance_copay_percent)}%)` : ''}`,
                fmtMoney(sym, inv.insurance_patient_amount)]] : []),
            ...(num(inv.insurance_insurer_amount)
              ? [[`Insurer share${inv.insurance_payer_name ? ` (${inv.insurance_payer_name})` : ''}`,
                fmtMoney(sym, inv.insurance_insurer_amount)]] : []),
            ...(netDue ? [['Customer total due', fmtMoney(sym, netDue)]] : []),
          ],
          remarks: inv.remarks || '',
          fbr_invoice_number: inv.fbr_invoice_number || '',
        };
      }
    }
  } else if (type === 'purchase_invoice') {
    if (id) {
      const [rows] = await pool.query(
        `SELECT pi.*, s.name AS s_name, s.phone AS s_phone, s.email AS s_email, s.address AS s_address
         FROM purchase_invoices pi LEFT JOIN suppliers s ON s.id = pi.supplier_id WHERE pi.id = ? LIMIT 1`, [id]);
      if (!rows.length) ctx.exists = false;
      if (rows.length) {
        const inv = rows[0];
        ctx.doc = inv;
        ctx.title = `Purchase Invoice ${inv.posted_number || ''}`.trim();
        ctx.filename = `purchase-invoice-${inv.posted_number || id}.pdf`;
        ctx.party_type = 'supplier'; ctx.party_id = inv.supplier_id;
        ctx.recipient_name = inv.s_name || '';
        ctx.recipient_phone = inv.s_phone || '';
        ctx.recipient_email = inv.s_email || '';
        // Purchase lines are pack-based (Malik, 2026-12-11): thermal
        // shows product name, quantity (pack), pack price, subtotal;
        // A4 shows full info. Carry every pack/unit field with
        // fallbacks so a row written by any path (direct entry, PO
        // conversion, import) still renders its products — never a
        // total-only document.
        const items = await productItems('purchase_invoice_items', 'purchase_invoice_id', id, (it) => {
          const packSize = num(it.pack_size) || 0;
          const unitQty = num(it.unit_quantity ?? it.quantity);
          const packQty = num(it.pack_quantity) || (packSize > 0 && unitQty ? Math.round((unitQty / packSize) * 100) / 100 : unitQty);
          const unitPrice = num(it.unit_purchase_price);
          const packPrice = num(it.pack_purchase_price) || (packSize > 0 ? Math.round(unitPrice * packSize * 100) / 100 : unitPrice);
          const discPct = num(it.item_discount_percentage);
          let sub = num(it.sub_total);
          if (!sub && packQty && packPrice) {
            sub = Math.round(packQty * packPrice * (1 - discPct / 100) * 100) / 100;
          }
          return {
            name: it.p_name || 'Item', code: it.p_code || '', barcode: it.p_barcode || it.p_code || '',
            qty: packQty, bonus: num(it.pack_bonus) || 0,
            price: packPrice, sub,
            packQty, packSize, packPrice, unitQty, unitPrice,
            unitBonus: num(it.unit_bonus) || 0, discPct: it.item_discount_percentage == null ? null : discPct,
            batch: it.batch || '', expiry: dateOnly(it.expiry), dosage: '',
          };
        });
        const total = num(inv.total_amount);
        const paid = num(inv.total_paid);
        ctx.printDoc = {
          title: 'PURCHASE INVOICE', docNo: inv.posted_number || String(id),
          itemsKind: 'purchase',
          partyLabel: 'Supplier', partyName: ctx.recipient_name,
          partyPhone: ctx.recipient_phone, partyAddress: inv.s_address || '',
          statusText: inv.status === 'reversed' ? 'REVERSED' : '',
          meta: [
            ['Date', dateOnly(inv.posted_date)],
            ['Bill Type', `${inv.invoice_type || 'debit'} / ${inv.payment_method || 'cash'}`],
            ['Supplier Bill', inv.invoice_number || ''],
            ['Due date', dateOnly(inv.due_date)],
          ],
          items,
          totals: [
            // Gross = items sum (total_amount already includes tax and
            // bill discount: total = gross + tax - discount).
            ['Gross', fmtMoney(sym, items.length
              ? items.reduce((a, it) => a + num(it.sub), 0)
              : total - num(inv.tax_amount) + num(inv.discount_amount))],
            ...(num(inv.discount_amount) ? [['Bill discount', `-${fmtMoney(sym, inv.discount_amount)}`]] : []),
            ...(num(inv.tax_amount) ? [[`Tax${num(inv.tax_percentage) ? ` (${num(inv.tax_percentage)}%)` : ''}`, fmtMoney(sym, inv.tax_amount)]] : []),
            ...(num(inv.gst_amount) ? [['GST', fmtMoney(sym, inv.gst_amount)]] : []),
            ...(num(inv.further_amount) ? [['Further tax', fmtMoney(sym, inv.further_amount)]] : []),
            ...(num(inv.fed_amount) ? [['FED', fmtMoney(sym, inv.fed_amount)]] : []),
            ...(num(inv.wht_amount) ? [['WHT withheld', `-${fmtMoney(sym, inv.wht_amount)}`]] : []),
            ...(num(inv.advance_tax_amount) ? [[`Advance tax u/s 236H${num(inv.advance_tax_rate) ? ` @${num(inv.advance_tax_rate)}%` : ''}`, fmtMoney(sym, inv.advance_tax_amount)]] : []),
            ...(num(inv.advance_tax_amount) && inv.advance_tax_cpr_no ? [['CPR No', String(inv.advance_tax_cpr_no)]] : []),
            ['Total', fmtMoney(sym, total), true],
            ...(paid ? [['Amount Paid', fmtMoney(sym, paid)]] : []),
            ...(total - paid > 0.004 ? [['Balance Payable', fmtMoney(sym, total - paid)]] : []),
          ],
          remarks: inv.remarks || '',
          closing: 'Goods received & verified against supplier bill.',
        };
      }
    }
  } else if (type === 'purchase_order') {
    if (id) {
      const [rows] = await pool.query(
        `SELECT po.*, s.name AS s_name, s.phone AS s_phone, s.email AS s_email, s.address AS s_address
         FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id WHERE po.id = ? LIMIT 1`, [id]);
      if (!rows.length) ctx.exists = false;
      if (rows.length) {
        const po = rows[0];
        ctx.doc = po;
        ctx.title = `Purchase Order ${po.number || ''}`.trim();
        ctx.filename = `purchase-order-${po.number || id}.pdf`;
        ctx.party_type = 'supplier'; ctx.party_id = po.supplier_id;
        ctx.recipient_name = po.s_name || '';
        ctx.recipient_phone = po.s_phone || '';
        ctx.recipient_email = po.s_email || '';
        const items = await productItems('purchase_order_items', 'purchase_order_id', id, (it) => {
          const qty = num(it.ordered_quantity);
          const price = num(it.unit_purchase_price);
          const disc = qty * price * (num(it.item_discount_percentage) / 100);
          return {
            name: it.p_name || 'Item', code: it.p_code || '', barcode: it.p_barcode || it.p_code || '',
            qty, bonus: it.unit_bonus || 0, price, discPct: it.item_discount_percentage == null ? null : num(it.item_discount_percentage),
            sub: Math.round((qty * price - disc) * 100) / 100,
            batch: '', expiry: '', dosage: '',
          };
        });
        const gross = items.reduce((a, it) => a + num(it.qty) * num(it.price), 0);
        const total = items.reduce((a, it) => a + num(it.sub), 0);
        ctx.printDoc = {
          title: 'PURCHASE ORDER', docNo: po.number || String(id),
          partyLabel: 'Supplier', partyName: ctx.recipient_name,
          partyPhone: ctx.recipient_phone, partyAddress: po.s_address || '',
          statusText: po.status ? String(po.status).toUpperCase() : '',
          meta: [
            ['Date', dateOnly(po.date)],
            ['Reference', po.reference || ''],
            ['Expected', dateOnly(po.expected_received_date)],
          ],
          items,
          totals: [
            ['Gross', fmtMoney(sym, gross)],
            ...(gross - total > 0.004 ? [['Item discount', `-${fmtMoney(sym, gross - total)}`]] : []),
            ['Total', fmtMoney(sym, total), true],
          ],
          remarks: po.notes || '',
          closing: 'Authorized Purchase Order — subject to quantity & expiry verification upon delivery.',
        };
      }
    }
  } else if (type === 'sale_return' || type === 'purchase_return') {
    if (id) {
      const isSale = type === 'sale_return';
      const [rows] = await pool.query(
        isSale
          ? `SELECT r.*, c.name AS p_name2, c.phone AS p_phone, c.email AS p_email, c.address AS p_address, si.posted_number AS orig_number
             FROM sale_returns r LEFT JOIN customers c ON c.id = r.customer_id
             LEFT JOIN sale_invoices si ON si.id = r.sale_invoice_id WHERE r.id = ? LIMIT 1`
          : `SELECT r.*, s.name AS p_name2, s.phone AS p_phone, s.email AS p_email, s.address AS p_address, pi.posted_number AS orig_number
             FROM purchase_returns r LEFT JOIN suppliers s ON s.id = r.supplier_id
             LEFT JOIN purchase_invoices pi ON pi.id = r.purchase_invoice_id WHERE r.id = ? LIMIT 1`, [id]);
      if (!rows.length) ctx.exists = false;
      if (rows.length) {
        const r = rows[0];
        ctx.doc = r;
        ctx.title = `${isSale ? 'Sale Return' : 'Purchase Return'} ${r.posted_number || ''}`.trim();
        ctx.filename = `${type}-${r.posted_number || id}.pdf`;
        ctx.party_type = isSale ? 'customer' : 'supplier';
        ctx.party_id = isSale ? r.customer_id : r.supplier_id;
        ctx.recipient_name = r.p_name2 || '';
        ctx.recipient_phone = r.p_phone || '';
        ctx.recipient_email = r.p_email || '';
        const items = isSale
          ? await productItems('sale_return_items', 'sale_return_id', id, (it) => ({
            name: it.p_name || 'Item', code: it.p_code || '', barcode: it.p_barcode || it.p_code || '',
            qty: it.unit_return_quantity, bonus: 0, price: it.unit_sale_price,
            discPct: it.item_discount_percentage == null ? null : num(it.item_discount_percentage), sub: it.sub_total,
            batch: it.batch_number || '', expiry: dateOnly(it.expiry), dosage: '',
          }))
          : await productItems('purchase_return_items', 'purchase_return_id', id, (it) => ({
            name: it.p_name || 'Item', code: it.p_code || '', barcode: it.p_barcode || it.p_code || '',
            qty: it.return_unit_quantity, bonus: 0, price: it.unit_purchase_price,
            discPct: it.item_discount_percentage == null ? null : num(it.item_discount_percentage), sub: it.sub_total,
            batch: it.batch || '', expiry: dateOnly(it.expiry), dosage: '',
          }));
        const total = num(r.total);
        const credited = num(r.credited_amount);
        ctx.printDoc = {
          title: isSale ? 'SALE RETURN / CREDIT NOTE' : 'PURCHASE RETURN / DEBIT NOTE',
          docNo: r.posted_number || String(id),
          partyLabel: isSale ? 'Customer' : 'Supplier', partyName: ctx.recipient_name,
          partyPhone: ctx.recipient_phone, partyAddress: r.p_address || '',
          meta: [
            ['Date', dateOnly(r.date)],
            ['Original Invoice', r.orig_number || ''],
            ['Settlement', r.settlement_mode || r.payment_method || ''],
          ],
          items,
          totals: [
            ['Gross', fmtMoney(sym, r.gross_total)],
            ...(num(r.discount_amount) ? [['Discount', `-${fmtMoney(sym, r.discount_amount)}`]] : []),
            ...(num(r.tax_amount) ? [['Tax', fmtMoney(sym, r.tax_amount)]] : []),
            ['Total', fmtMoney(sym, total), true],
            ...(credited ? [[isSale ? 'Refunded / Credited' : 'Credited / Settled', fmtMoney(sym, credited)]] : []),
          ],
          remarks: r.remarks || '',
          fbr_invoice_number: isSale ? (r.fbr_invoice_number || '') : '',
          closing: isSale ? 'Return processed. Please retain this credit note.' : 'Debit note issued to supplier.',
        };
      }
    }
  } else if (type === 'payment') {
    if (id) {
      const [rows] = await pool.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [id]);
      if (!rows.length) ctx.exists = false;
      if (rows.length) {
        const p = rows[0];
        ctx.doc = p;
        ctx.title = `Payment ${p.payment_number || ''}`.trim();
        ctx.filename = `payment-${p.payment_number || id}.pdf`;
        const [party, accountName] = await Promise.all([
          loadParty(p.party_type, p.party_id),
          p.account_id
            ? pool.query('SELECT name FROM accounts WHERE id = ? LIMIT 1', [p.account_id])
              .then(([acc]) => acc[0]?.name || '').catch(() => '')
            : Promise.resolve(''),
        ]);
        const isCustomer = p.party_type === 'customer';
        ctx.printDoc = {
          title: isCustomer ? 'PAYMENT RECEIPT' : 'PAYMENT VOUCHER',
          docNo: p.payment_number || String(id),
          partyLabel: isCustomer ? 'Received From' : 'Paid To',
          partyName: ctx.recipient_name, partyPhone: ctx.recipient_phone,
          partyAddress: party.address || '',
          statusText: p.status === 'reversed' ? 'REVERSED' : '',
          meta: [
            ['Date', dateOnly(p.payment_date)],
            ['Method', p.payment_method || ''],
            ['Account', accountName],
            ['Reference', p.reference || ''],
            ['Cheque', p.cheque_number ? `${p.cheque_number}${p.bank_name ? ` (${p.bank_name})` : ''}` : ''],
          ],
          items: [],
          totals: [
            ['Amount', fmtMoney(sym, p.amount), true],
            ...(num(p.allocated_amount) ? [['Allocated', fmtMoney(sym, p.allocated_amount)]] : []),
            ...(num(p.unapplied_amount) ? [['Unapplied', fmtMoney(sym, p.unapplied_amount)]] : []),
          ],
          remarks: p.notes || '',
          closing: isCustomer ? 'Thank you for your payment.' : '',
        };
      }
    }
  } else if (type === 'quotation') {
    if (id) {
      const [rows] = await pool.query('SELECT * FROM invoice_drafts WHERE id = ? LIMIT 1', [id]);
      if (!rows.length) ctx.exists = false;
      if (rows.length) {
        const d = rows[0];
        ctx.doc = d;
        let payload = {};
        try { payload = typeof d.payload === 'string' ? JSON.parse(d.payload) : (d.payload || {}); } catch { payload = {}; }
        ctx.title = d.title || 'Quotation';
        ctx.filename = `quotation-${id}.pdf`;
        ctx.recipient_name = d.party_name || payload.patient_name || '';
        const rawItems = Array.isArray(payload.items) ? payload.items : [];
        // One batched lookup for lines missing a name (was N+1).
        const missingIds = [...new Set(rawItems
          .filter((it) => !(it.product_name || it.name) && it.product_id)
          .map((it) => Number(it.product_id)))];
        const productById = new Map();
        if (missingIds.length) {
          const [prs] = await pool.query(
            `SELECT id, name, product_code, barcode FROM products WHERE id IN (${missingIds.map(() => '?').join(',')})`,
            missingIds);
          for (const pr of prs) productById.set(Number(pr.id), pr);
        }
        const items = [];
        for (const it of rawItems) {
          let name = it.product_name || it.name || '';
          let code = it.product_code || '';
          if (!name && it.product_id) {
            const pr = productById.get(Number(it.product_id));
            name = pr?.name || 'Item';
            code = pr?.product_code || '';
          }
          const qty = num(it.quantity ?? it.unit_quantity ?? it.ordered_quantity);
          const price = num(it.price ?? it.unit_purchase_price ?? it.unit_sale_price);
          items.push({
            name: name || 'Item', code, barcode: code, qty, bonus: it.bonus || 0,
            price, sub: num(it.sub_total ?? qty * price), batch: it.batch_number || it.batch || '',
            expiry: dateOnly(it.expiry), dosage: it.dosage_instruction || '',
          });
        }
        ctx.items = items;
        const total = num(d.total_amount ?? payload.total ?? payload.total_amount);
        ctx.printDoc = {
          title: 'QUOTATION', docNo: String(id),
          partyLabel: 'Customer', partyName: ctx.recipient_name,
          meta: [['Date', dateOnly(d.created_at)], ['Status', d.status || '']],
          items,
          totals: [
            ...(num(payload.gross_amount) ? [['Gross', fmtMoney(sym, payload.gross_amount)]] : []),
            ...(num(payload.discount_amount) ? [['Discount', `-${fmtMoney(sym, payload.discount_amount)}`]] : []),
            ...(num(payload.tax_amount) ? [['Tax', fmtMoney(sym, payload.tax_amount)]] : []),
            ['Total', fmtMoney(sym, total), true],
          ],
          remarks: payload.remarks || '',
          closing: 'This is a quotation, not a tax invoice.',
        };
      }
    }
  } else if (type === 'customer_ledger' || type === 'supplier_ledger') {
    const isCustomer = type === 'customer_ledger';
    const partyId = isCustomer ? params.customer_id : params.supplier_id;
    ctx.title = isCustomer ? 'Customer Ledger' : 'Supplier Ledger';
    ctx.filename = `${type}-${partyId || 'party'}.pdf`;
    const from = dateOnly(params.from);
    const to = dateOnly(params.to);
    const ledgerTable = isCustomer ? 'customer_ledgers' : 'supplier_ledgers';
    const ledgerFk = isCustomer ? 'customer_id' : 'supplier_id';
    // Party and entries are independent reads — together, not serially.
    const [party, entries] = await Promise.all([
      partyId ? loadParty(isCustomer ? 'customer' : 'supplier', partyId) : Promise.resolve({}),
      partyId
        ? pool.query(
          `SELECT * FROM ${ledgerTable} WHERE ${ledgerFk} = ?
           ${from ? 'AND entry_date >= ?' : ''} ${to ? 'AND entry_date <= ?' : ''}
           ORDER BY entry_date ASC, id ASC LIMIT 500`,
          [partyId, ...(from ? [from] : []), ...(to ? [to] : [])]).then(([rows]) => rows)
        : Promise.resolve([]),
    ]);
    if (partyId && !ctx.party) ctx.exists = false;
    let running = 0;
    const tableRows = entries.map((e) => {
      const paidToCustomer = isCustomer && e.money_direction === 'paid';
      const debit = isCustomer
        ? num(e.invoice_total) + (paidToCustomer && e.entry_type === 'payment' ? num(e.credited_amount) : 0)
        : num(e.debited_amount) + (e.entry_type === 'invoice' ? num(e.invoice_total) : 0);
      const credit = isCustomer
        ? num(e.total_received) + (paidToCustomer ? 0 : num(e.credited_amount))
        : num(e.total_paid);
      running += debit - credit;
      return [
        dateOnly(e.entry_date),
        e.description || e.posted_number || e.invoice_number || e.entry_type || '',
        debit ? fmtMoney(sym, debit) : '',
        credit ? fmtMoney(sym, credit) : '',
        fmtMoney(sym, running),
      ];
    });
    ctx.printDoc = {
      title: isCustomer ? 'CUSTOMER LEDGER' : 'SUPPLIER LEDGER',
      docNo: '',
      partyLabel: isCustomer ? 'Customer' : 'Supplier',
      partyName: ctx.recipient_name, partyPhone: ctx.recipient_phone,
      partyAddress: party.address || '',
      meta: [
        ['From', from || 'Beginning'],
        ['To', to || dateOnly(new Date().toISOString())],
        ['Entries', String(entries.length)],
      ],
      items: [],
      sections: [{
        title: 'Statement',
        headers: ['Date', 'Description', 'Debit', 'Credit', 'Balance'],
        aligns: ['left', 'left', 'right', 'right', 'right'],
        widths: [1.2, 3.4, 1.3, 1.3, 1.4],
        rows: tableRows.length ? tableRows : [['', 'No entries in this period.', '', '', '']],
      }],
      totals: [['Closing balance', fmtMoney(sym, running), true]],
    };
  } else if (type === 'stock_disposal') {
    if (id) {
      const [rows] = await pool.query('SELECT * FROM stock_disposals WHERE id = ? LIMIT 1', [id]);
      if (!rows.length) ctx.exists = false;
      if (rows.length) {
        const d = rows[0];
        ctx.doc = d;
        ctx.title = `Stock Disposal ${d.disposal_number || ''}`.trim();
        ctx.filename = `stock-disposal-${d.disposal_number || id}.pdf`;
        const items = await productItems('stock_disposal_items', 'stock_disposal_id', id, (it) => ({
          name: it.p_name || 'Item', code: it.p_code || '', barcode: it.p_barcode || it.p_code || '',
          qty: it.dispose_qty, bonus: 0, price: it.unit_sale_price, sub: it.retail_value,
          batch: it.batch_number || '', expiry: dateOnly(it.expiry_date), dosage: '',
          detail: it.item_note || '',
        }));
        ctx.printDoc = {
          title: 'STOCK DISPOSAL CERTIFICATE', docNo: d.disposal_number || String(id),
          partyLabel: '', partyName: '',
          statusText: d.status ? String(d.status).toUpperCase() : '',
          meta: [
            ['Date', dateOnly(d.disposal_date)],
            ['Cause', d.cause || ''],
            ['Method', d.disposal_method || ''],
            ['Reference', d.reference_no || ''],
            ['Witness', [d.witness_name, d.witness_designation].filter(Boolean).join(', ')],
          ],
          items,
          totals: [
            ['Total quantity', String(num(d.total_qty))],
            ['Cost value', fmtMoney(sym, d.total_cost_value)],
            ['Retail value', fmtMoney(sym, d.total_retail_value), true],
          ],
          remarks: d.notes || '',
        };
      }
    }
  } else if (type === 'cash_drawer_session') {
    if (id) {
      const [[rows], [moves]] = await Promise.all([
        pool.query(
          `SELECT s.*, u.name AS user_name FROM cash_drawer_sessions s
           LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ? LIMIT 1`, [id]),
        pool.query(
          `SELECT type, COUNT(*) AS n, COALESCE(SUM(amount),0) AS total
           FROM cash_drawer_transactions WHERE session_id = ? GROUP BY type ORDER BY type`, [id]).catch(() => [[]]),
      ]);
      if (!rows.length) ctx.exists = false;
      if (rows.length) {
        const s = rows[0];
        ctx.doc = s;
        ctx.title = `Cash Drawer Session #${id}`;
        ctx.filename = `cash-drawer-session-${id}.pdf`;
        ctx.printDoc = {
          title: 'CASH DRAWER SESSION', docNo: String(id),
          partyLabel: 'Cashier', partyName: s.user_name || '',
          statusText: s.status ? String(s.status).toUpperCase() : '',
          meta: [
            ['Opened', s.opened_at ? String(s.opened_at).slice(0, 16).replace('T', ' ') : ''],
            ['Closed', s.closed_at ? String(s.closed_at).slice(0, 16).replace('T', ' ') : ''],
          ],
          items: [],
          sections: moves.length ? [{
            title: 'Movements',
            headers: ['Type', 'Count', 'Amount'],
            aligns: ['left', 'right', 'right'],
            widths: [3, 1.2, 1.8],
            rows: moves.map((m) => [String(m.type || ''), String(m.n), fmtMoney(sym, m.total)]),
          }] : [],
          totals: [
            ['Opening balance', fmtMoney(sym, s.opening_balance)],
            ['Expected closing', fmtMoney(sym, s.closing_balance_expected)],
            ['Actual closing', fmtMoney(sym, s.closing_balance_actual)],
            ['Difference', fmtMoney(sym, s.difference), true],
          ],
          remarks: s.notes || '',
        };
      }
    }
  } else if (type === 'stocktake_session') {
    if (id) {
      const [[rows], [items]] = await Promise.all([
        pool.query(
          `SELECT s.*, u.name AS user_name FROM stocktake_sessions s
           LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ? LIMIT 1`, [id]),
        pool.query(
          `SELECT si.*, p.name AS p_name FROM stocktake_items si
           LEFT JOIN products p ON p.id = si.product_id
           WHERE si.stocktake_session_id = ? ORDER BY si.id LIMIT 1000`, [id]),
      ]);
      if (!rows.length) ctx.exists = false;
      if (rows.length) {
        const s = rows[0];
        ctx.doc = s;
        ctx.title = `Stocktake ${s.reference_no || ''}`.trim();
        ctx.filename = `stocktake-${s.reference_no || id}.pdf`;
        ctx.items = items;
        const varianceTotal = items.reduce((a, it) => a + num(it.variance_value), 0);
        ctx.printDoc = {
          title: 'STOCKTAKE', docNo: s.reference_no || String(id),
          partyLabel: 'Counted By', partyName: s.user_name || '',
          statusText: s.status ? String(s.status).toUpperCase() : '',
          meta: [
            ['Type', s.session_type || ''],
            ['Scope', s.scope_type || ''],
            ['Started', s.started_at ? String(s.started_at).slice(0, 16).replace('T', ' ') : ''],
            ['Completed', s.completed_at ? String(s.completed_at).slice(0, 16).replace('T', ' ') : ''],
            ['Items counted', String(items.length)],
          ],
          items: [],
          sections: [{
            title: 'Counted Items',
            headers: ['Item', 'Batch', 'System', 'Counted', 'Variance'],
            aligns: ['left', 'left', 'right', 'right', 'right'],
            widths: [3.6, 1.4, 1, 1, 1.1],
            rows: items.map((it) => [
              it.p_name || 'Item', it.batch_number || '',
              String(num(it.system_qty)), String(num(it.counted_qty)), String(num(it.variance_qty)),
            ]),
          }],
          totals: [['Variance value', fmtMoney(sym, varianceTotal), true]],
          remarks: s.notes || '',
        };
      }
    }
  } else if (type === 'regular_refill_reminder') {
    const cid = params.customer_id || id;
    const party = cid ? await loadParty('customer', cid) : {};
    if (cid && !ctx.party) ctx.exists = false;
    ctx.title = 'Refill Reminder';
    ctx.filename = `refill-reminder-${cid || 'customer'}.pdf`;
    ctx.printDoc = {
      title: 'REFILL REMINDER', docNo: '',
      partyLabel: 'Customer', partyName: ctx.recipient_name,
      partyPhone: ctx.recipient_phone, partyAddress: party.address || '',
      meta: [
        ['Date', dateOnly(new Date().toISOString())],
        ['Next refill', dateOnly(party.next_refill_date)],
      ],
      items: [],
      message: params.message
        ? String(params.message)
        : `Dear ${ctx.recipient_name || 'Customer'}, this is a friendly reminder that your regular medicine refill is due. Please visit ${store.store_name || 'our pharmacy'} or reply to this message and we will prepare it for you.`,
      closing: 'Thank you for choosing us for your healthcare needs.',
    };
  }
  ctx.store_name = store.store_name || 'Karobar App Store';
  ctx.currency_symbol = sym;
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
    purchase_order: 'purchase_orders', sale_return: 'sale_returns',
    purchase_return: 'purchase_returns',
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
// `wa` = { enabled, provider, country_code }, derived from the
// settings row resolveShareContext already loaded (no second query).
function getShareWhatsappSettings(setting = {}) {
  const s = setting || {};
  return {
    enabled: Number(s.whatsapp_enabled) === 1,
    provider: String(s.whatsapp_provider || 'local_agent'),
    country_code: String(s.whatsapp_default_country_code || '92'),
  };
}

// Build the WhatsApp caption server-side from the Settings message
// template (whatsapp_message_en / _ur) with the document's real values
// substituted for its {placeholders} — the small share popup sends only
// the number, so this is the message the customer actually receives.
// Returns '' when no usable template exists (caller falls back to the
// document title). Lines whose placeholders all resolve empty are
// dropped, and unknown placeholders are stripped, so a raw "{total}"
// or a dangling "Tel:" line never reaches a customer. The shipped
// default template is headed "SALE INVOICE", so it is only applied to
// sale documents; a generic custom template applies to every type.
function buildShareWhatsAppMessage(ctx, template, note) {
  const raw = String(template || '').trim();
  if (!raw) return '';
  const isSaleDoc = ctx.type === 'sale_invoice' || ctx.type === 'delivery_challan';
  if (!isSaleDoc && /sale invoice|سیل انوائس/i.test(raw)) return '';
  const setting = ctx.setting || {};
  const doc = ctx.doc || {};
  const pd = ctx.printDoc || {};
  const sym = ctx.currency_symbol || setting.currency_symbol || 'Rs.';
  const totals = {};
  for (const [label, value] of pd.totals || []) totals[String(label).toLowerCase()] = value;
  const metaRows = {};
  for (const [label, value] of pd.meta || []) metaRows[String(label).toLowerCase()] = value;
  const money = (v) => (v === null || v === undefined || v === '' ? '' : fmtMoney(sym, v));
  const totalRaw = doc.total ?? doc.total_amount ?? doc.amount;
  const receivedRaw = doc.total_receive ?? doc.total_paid ?? doc.credited_amount;
  const items = pd.items || [];
  const units = items.reduce((sum, it) => sum + num(it.qty ?? it.unitQty ?? it.packQty), 0);
  const values = {
    store_name: ctx.store_name || setting.store_name || '',
    store_address: setting.address || '',
    address: setting.address || '',
    store_phone: setting.phone_number || '',
    phone: setting.phone_number || '',
    invoice_no: pd.docNo || doc.posted_number || doc.number || doc.payment_number
      || doc.disposal_number || doc.reference_no || '',
    date: metaRows.date || dateOnly(doc.date || doc.posted_date || doc.entry_date || doc.created_at),
    customer_name: ctx.recipient_name || '',
    items: items.length ? (units ? `${items.length} (${units} units)` : String(items.length)) : '',
    items_count: items.length ? String(items.length) : '',
    total: money(totalRaw) || totals.total || totals['closing balance'] || totals.amount || '',
    received: money(receivedRaw) || totals.received || totals['amount paid'] || '',
    balance_due: (totalRaw !== null && totalRaw !== undefined && receivedRaw !== null && receivedRaw !== undefined)
      ? money(num(totalRaw) - num(receivedRaw))
      : (totals['remaining (this bill)'] || totals['balance payable'] || ''),
    total_balance: totals['customer total due'] || totals['closing balance'] || '',
    note: String(note || '').trim(),
  };
  values.document_no = values.invoice_no;
  values.bill_no = values.invoice_no;
  values.invoice_date = values.date;
  values.customer = values.customer_name;
  values.recipient_name = values.customer_name;
  values.items_summary = values.items;
  values.total_units = units ? String(units) : '';
  values.units = values.total_units;
  values.invoice_total = values.total;
  values.amount_received = values.received;
  values.remaining = values.balance_due;
  values.account_balance = values.total_balance;
  values.ledger_balance = values.total_balance;
  values.closing_note = values.note;
  values.return_policy = values.note;
  values.document_title = ctx.title || '';
  values.title = ctx.title || '';

  const placeholderRe = /\{\{?\s*([a-z_]+)\s*\}?\}/gi;
  const lines = raw.split('\n').filter((line) => {
    // No closing note: its heading must not dangle above nothing.
    if (!values.note && /terms\s*&\s*return policy|ضروری\s*ہدایات/i.test(line)) return false;
    const names = [...line.matchAll(placeholderRe)].map((m) => m[1].toLowerCase());
    // Keep plain lines; drop a line only when every placeholder on it
    // resolved empty (e.g. "Tel: {store_phone}" with no store phone).
    return names.length === 0 || names.some((n) => String(values[n] ?? '').trim() !== '');
  });
  const text = lines.join('\n')
    .replace(placeholderRe, (m, name) => String(values[String(name).toLowerCase()] ?? ''))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

function shareMetadata(type, params, ctx, wa = {}) {
  // The user's Settings selection drives the document: paper size from
  // share_paper_size, design from thermal_template/a4_template for that
  // paper, logo from share_show_logo. Explicit request params (the
  // Share modal's picker) still override for that one send.
  const setting = ctx.setting || {};
  const paperSize = SUPPORTED_PAPER_SIZES.includes(params.size)
    ? params.size
    : (SUPPORTED_PAPER_SIZES.includes(setting.share_paper_size) ? setting.share_paper_size : 'a4');
  const settingDesign = paperSize === 'thermal' ? setting.thermal_template : setting.a4_template;
  const requestedDesign = String(params.template || settingDesign || 'standard').trim().toLowerCase();
  let design = 'standard';
  let customTemplate = null;
  if (SUPPORTED_PDF_DESIGNS.includes(requestedDesign)) {
    design = requestedDesign;
  } else if (isCustomTemplateId(requestedDesign)) {
    customTemplate = findCustomTemplate(setting, requestedDesign);
    if (!customTemplate) {
      const e = new Error(`Print template "${requestedDesign}" no longer exists. Pick a template in Settings > Printer.`);
      e.status = 422; e.errors = { template: ['Custom template not found.'] };
      throw e;
    }
    design = customTemplate.id;
  }
  const phone = String(ctx.recipient_phone || '').replace(/\D/g, '');
  const normalizedPhone = phone.startsWith('92') ? phone : (phone.startsWith('0') ? `92${phone.slice(1)}` : phone);
  const whatsappText = `${ctx.title} from ${ctx.store_name}${ctx.recipient_name ? ` for ${ctx.recipient_name}` : ''}.`;
  // Settings message template with real placeholder values; the plain
  // title line is the fallback when no template is configured.
  const whatsappTextEn = buildShareWhatsAppMessage(
    ctx, setting.whatsapp_message_en, setting.note_en || setting.note,
  ) || whatsappText;
  const whatsappTextUr = buildShareWhatsAppMessage(
    ctx, setting.whatsapp_message_ur, setting.note_ur || setting.note,
  ) || whatsappText;
  const emailSubject = `${ctx.title} — ${ctx.store_name}`;
  const emailBody = `Dear ${ctx.recipient_name || 'Customer'},\n\nPlease find attached your ${ctx.title.toLowerCase()} from ${ctx.store_name}.\n\nThank you.`;
  const templates = [
    { id: 'standard', name: 'Standard Corporate', desc: 'Classic navy header with structured borders' },
    { id: 'minimal', name: 'Minimal Clean', desc: 'Light borders and airy ink-saving layout' },
    { id: 'detailed', name: 'Executive Detailed', desc: 'Royal blue theme with product codes & full breakdown' },
    { id: 'compact', name: 'Compact High-Density', desc: 'Condensed spacing to fit maximum items per page' },
    { id: 'bold', name: 'Bold Modern', desc: 'High-contrast emerald header banner' },
    { id: 'barcode', name: 'Barcode & SKU', desc: 'Includes SKU/barcode column and reference strip' },
    ...parseCustomTemplates(setting.print_custom_templates_json).map((t) => ({
      id: t.id, name: t.name, desc: `Custom template (${t.base} base)`,
      custom: true, base: t.base, options: t.options,
    })),
  ];
  return {
    type,
    document_title: ctx.title,
    filename: ctx.filename,
    paper_size: paperSize,
    paper_size_label: paperSize === 'thermal' ? 'Thermal (58mm × 80mm)' : 'A4 Size',
    pdf_template: design,
    custom_template: customTemplate,
    pdf_template_label: (templates.find((t) => t.id === design) || {}).name || design,
    show_logo: params.show_logo !== undefined ? Boolean(params.show_logo) : setting.share_show_logo !== 0 && setting.share_show_logo !== false,
    has_logo: Boolean(setting.logo_path),
    logo_url: setting.logo_path ? signedStorageUrl(String(setting.logo_path).replace(/^\/+/, '')) : null,
    available_pdf_templates: templates,
    party_type: ctx.party_type,
    party_id: ctx.party_id,
    recipient_name: ctx.recipient_name,
    recipient_phone: ctx.recipient_phone,
    normalized_phone: normalizedPhone,
    recipient_email: ctx.recipient_email,
    whatsapp_text: whatsappTextEn,
    whatsapp_text_en: whatsappTextEn,
    whatsapp_text_ur: whatsappTextUr,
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
      show_logo: req.query.show_logo === undefined ? undefined : (req.query.show_logo === 'true' || req.query.show_logo === '1'),
    };
    const errors = validateShareParams(params);
    if (Object.keys(errors).length) return validationError(res, errors);
    const ctx = await resolveShareContext(params.type, params);
    if (!ctx.exists) return res.status(404).json({ message: 'Not found' });
    const wa = getShareWhatsappSettings(ctx.setting);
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
      show_logo: req.query.show_logo === undefined ? undefined : (req.query.show_logo === 'true' || req.query.show_logo === '1'),
    };
    const errors = validateShareParams(params);
    if (Object.keys(errors).length) return validationError(res, errors);
    const ctx = await resolveShareContext(params.type, params);
    if (!ctx.exists) return res.status(404).json({ message: 'Not found' });
    const wa = getShareWhatsappSettings(ctx.setting);
    const meta = shareMetadata(params.type, params, ctx, wa);
    if (String(req.query.format || '').toLowerCase() === 'html') {
      // Same normalized print document as the PDF — never a raw row dump.
      const pd = ctx.printDoc || {};
      const isPurchase = pd.itemsKind === 'purchase';
      const itemRows = (pd.items || []).map((it, i) => isPurchase
        ? `<tr><td>${i + 1}</td><td>${esc(it.name)}${it.batch ? `<br><small>Batch: ${esc(it.batch)}${it.expiry ? ` | Exp: ${esc(it.expiry)}` : ''}</small>` : ''}</td><td style="text-align:right">${esc(it.packQty ?? it.qty ?? '')}</td><td style="text-align:right">${esc(it.packSize || '')}</td><td style="text-align:right">${esc(it.unitQty ?? '')}</td><td style="text-align:right">${esc(fmtMoney(ctx.currency_symbol, it.packPrice ?? it.price))}</td><td style="text-align:right">${esc(fmtMoney(ctx.currency_symbol, it.sub))}</td></tr>`
        : `<tr><td>${i + 1}</td><td>${esc(it.name)}</td><td style="text-align:right">${esc(it.qty ?? '')}</td><td style="text-align:right">${esc(fmtMoney(ctx.currency_symbol, it.price))}</td><td style="text-align:right">${esc(fmtMoney(ctx.currency_symbol, it.sub))}</td></tr>`).join('');
      const itemHead = isPurchase
        ? '<tr><th>#</th><th>Item</th><th style="text-align:right">Pack Qty</th><th style="text-align:right">Pack Size</th><th style="text-align:right">Unit Qty</th><th style="text-align:right">Pack Price</th><th style="text-align:right">Amount</th></tr>'
        : '<tr><th>#</th><th>Item</th><th style="text-align:right">Qty</th><th style="text-align:right">Price</th><th style="text-align:right">Amount</th></tr>';
      const metaRows = (pd.meta || []).filter(([, v]) => v !== '' && v != null)
        .map(([k, v]) => `<div><span style="font-weight:700">${esc(k)}:</span> <b>${esc(v)}</b></div>`).join('');
      const sectionHtml = (pd.sections || []).map((sec) => `
        ${sec.title ? `<h2>${esc(sec.title)}</h2>` : ''}
        <table>${sec.headers ? `<thead><tr>${sec.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>` : ''}
        <tbody>${(sec.rows || []).map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`).join('');
      const totalsRows = filterZeroTotalsRows(pd.totals || []).map(([k, v, bold]) =>
        `<tr><td style="border:none">${bold ? `<b>${esc(k)}</b>` : esc(k)}</td><td style="border:none;text-align:right">${bold ? `<b>${esc(v)}</b>` : esc(v)}</td></tr>`).join('');
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(meta.document_title)}</title>
<style>*{-webkit-print-color-adjust:exact;print-color-adjust:exact;}body{font-family:Arial,sans-serif;margin:40px;color:#000;font-weight:600}h1{font-size:23px;font-weight:800;border-bottom:2px solid #000;padding-bottom:8px}
table{border-collapse:collapse;width:100%;margin-top:16px}th,td{border:1px solid #000;padding:6px 8px;text-align:left;font-size:15px}
th{background:#000;color:#fff;font-weight:800}.meta{color:#000;font-size:14px;font-weight:700}b,strong{font-weight:800}</style></head><body>
<h1>${esc(ctx.store_name)}</h1>
<p><b>${esc(pd.title || meta.document_title)}${pd.docNo ? ` &bull; #${esc(pd.docNo)}` : ''}</b></p>
<p class="meta">Paper: ${esc(meta.paper_size_label)} &middot; Template: ${esc(meta.pdf_template_label)}</p>
${pd.partyName ? `<p><strong>${esc(pd.partyName)}</strong>${pd.partyLabel ? ` (${esc(pd.partyLabel)})` : ''}${pd.partyPhone ? ` &middot; ${esc(pd.partyPhone)}` : ''}</p>` : ''}
${metaRows}
${pd.message ? `<p>${esc(pd.message)}</p>` : ''}
${itemRows ? `<table><thead>${itemHead}</thead><tbody>${itemRows}</tbody></table>` : ''}
${sectionHtml}
${totalsRows ? `<table style="width:320px;margin-left:auto">${totalsRows}</table>` : ''}
${pd.remarks ? `<p${urduAttrs(pd.remarks)} style="font-size:11px;margin:3px 0;${urduStyle(pd.remarks)}">Remarks: ${urduText(pd.remarks)}</p>` : ''}
${pd.closing ? `<p${urduAttrs(pd.closing)} style="text-align:center;font-size:11px;font-weight:700;margin:3px 0;${urduStyle(pd.closing)}">${urduText(pd.closing)}</p>` : ''}
${meta.custom_template?.options?.footerNote ? `<p${urduAttrs(meta.custom_template.options.footerNote)} style="text-align:center;font-size:11px;font-weight:800;margin:3px 0;${urduStyle(meta.custom_template.options.footerNote)}">${urduText(meta.custom_template.options.footerNote)}</p>` : ''}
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
    const errors = validateShareParams(req.body || {}, { requireEmail: true });
    if (Object.keys(errors).length) return validationError(res, errors);
    const ctx = await resolveShareContext(req.body.type, req.body);
    if (!ctx.exists) return res.status(404).json({ message: 'Not found' });
    const meta = shareMetadata(req.body.type, req.body, ctx, getShareWhatsappSettings(ctx.setting));
    const pdfBuf = await buildSharePdfBuffer(meta, ctx);
    const subject = String(req.body.subject || meta.email_subject || meta.document_title || `${req.body.type} #${req.body.id || ''}`).trim();
    const message = String(req.body.message || '').trim() || meta.email_body;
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
    const errors = validateShareParams(req.body || {}, { requirePhone: true });
    if (Object.keys(errors).length) return validationError(res, errors);
    // Document PDFs go through the linked local agent only — never a
    // wa.me/download/browser fallback, and never the Cloud API text-only
    // path (it would drop the PDF while claiming success). Not linked /
    // agent down is a clear error the popup links to WhatsApp Settings.
    // The refill-reminder modal keeps its own legacy flow, exempt here.
    // Agent status (sidecar HTTP) and document resolve (DB) are
    // independent — run them together; the PDF is built only after
    // both pass, so a not-connected send never pays for PDF generation.
    const isRefill = req.body.type === 'regular_refill_reminder';
    const [ctx, agent] = await Promise.all([
      resolveShareContext(req.body.type, req.body),
      isRefill ? Promise.resolve(null) : getWhatsAppAgentStatus().catch(() => null),
    ]);
    if (!ctx.exists) return res.status(404).json({ message: 'Not found' });
    if (!isRefill && (!agent || !(agent.running && agent.connected))) {
      const linked = Boolean(agent?.linked);
      return res.json({
        ok: false,
        status: linked ? 'agent_stopped' : 'not_connected',
        message: linked
          ? 'WhatsApp is linked but the agent is not running, so nothing was sent. Start it in WhatsApp Settings, then try again.'
          : 'WhatsApp is not linked, so nothing was sent. Link it in WhatsApp Settings, then try again.',
      });
    }
    const meta = shareMetadata(req.body.type, req.body, ctx, getShareWhatsappSettings(ctx.setting));
    const pdfBuf = await buildSharePdfBuffer(meta, ctx);
    // Explicit caption wins (drag-drop confirm); otherwise the Settings
    // whatsapp_message_en/_ur template for the requested language
    // (language/message_language/lang: 'ur' picks Urdu), else the
    // document title line shareMetadata already fell back to.
    const lang = String(req.body.language || req.body.message_language || req.body.lang || '')
      .trim().toLowerCase();
    const templateText = lang.startsWith('ur') ? meta.whatsapp_text_ur : meta.whatsapp_text_en;
    const result = await sendWhatsAppMessage({
      phone: req.body.phone,
      message: String(req.body.message || '').trim() || templateText,
      filename: meta.filename,
      documentBuffer: pdfBuf,
    });
    // Never hand the client a fallback it could mistake for a send:
    // no pdf_base64 to download, no wa.me link to open.
    if (result && typeof result === 'object') {
      delete result.pdf_base64;
      delete result.wa_me_url;
      delete result.whatsapp_url;
    }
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

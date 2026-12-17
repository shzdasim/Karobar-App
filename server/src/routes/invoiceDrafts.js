// Invoice drafts — port of App\Http\Controllers\InvoiceDraftController.
// Drafts are held (unposted) invoice payloads. Posting delegates to the
// sale/purchase invoice store via an internal HTTP call (same as Laravel,
// which dispatches a fake request to those controllers), so the draft_id
// idempotency path in the invoice routes is exercised exactly once.
const express = require('express');
const crypto = require('crypto');
const { pool } = require('../db');
const { validationError, serialize } = require('../helpers');
const { authMiddleware, requirePerm, isAdmin } = require('../auth');
const { INTERNAL_HEADER, INTERNAL_MARKER } = require('../services/idempotency');

const router = express.Router();
router.use(authMiddleware);

const SALE_TYPES = ['sale_retail', 'sale_wholesale', 'quotation'];
const ALL_TYPES = ['sale_retail', 'sale_wholesale', 'quotation', 'purchase'];

function parsePayload(row) {
  if (!row) return row;
  if (row.payload && typeof row.payload === 'string') {
    try { row.payload = JSON.parse(row.payload); } catch { row.payload = {}; }
  }
  return row;
}

async function resolveDraft(conn, id) {
  if (/^\d+$/.test(String(id))) {
    const [rows] = await conn.query("SELECT * FROM invoice_drafts WHERE id = ? AND deleted_at IS NULL LIMIT 1", [id]);
    return rows[0] || null;
  }
  const [rows] = await conn.query("SELECT * FROM invoice_drafts WHERE uuid = ? AND deleted_at IS NULL LIMIT 1", [id]);
  return rows[0] || null;
}

function canAccessDraft(req, draft) {
  return isAdmin(req.user) || Number(draft.user_id) === Number(req.user.id);
}

async function extractPartyName(conn, type, payload) {
  if (SALE_TYPES.includes(type)) {
    const cid = payload.customer_id ?? null;
    if (cid) {
      const [rows] = await conn.query('SELECT name FROM customers WHERE id = ? LIMIT 1', [cid]);
      if (rows[0]) return rows[0].name;
    }
    return 'Walk-in Customer';
  }
  const sid = payload.supplier_id ?? null;
  if (sid) {
    const [rows] = await conn.query('SELECT name FROM suppliers WHERE id = ? LIMIT 1', [sid]);
    if (rows[0]) return rows[0].name;
  }
  return null;
}

function extractTotalAmount(type, payload) {
  if (SALE_TYPES.includes(type)) return Number(payload.total ?? 0);
  return Number(payload.total_amount ?? 0);
}

function defaultTitle(type, party, itemsCount) {
  const prefix = { sale_retail: 'Retail Sale', sale_wholesale: 'Wholesale Sale', quotation: 'Price Quotation', purchase: 'Purchase Invoice' }[type] || 'Draft';
  return `${prefix}${party ? ' - ' + party : ''} (${itemsCount} items)`;
}

// GET /api/invoice-drafts
router.get('/', requirePerm('sale-invoice.view', 'purchase-invoice.view'), async (req, res, next) => {
  try {
    const where = [];
    const params = [];
    if (req.query.user_id && isAdmin(req.user)) {
      where.push('user_id = ?'); params.push(req.query.user_id);
    } else {
      where.push('user_id = ?'); params.push(req.user.id);
    }
    if (req.query.type) { where.push('type = ?'); params.push(req.query.type); }
    const status = req.query.status || 'draft';
    if (status !== 'all') { where.push('status = ?'); params.push(status); }
    const [drafts] = await pool.query(
      `SELECT id, uuid, user_id, type, title, party_name, total_amount, items_count, version, status,
              payload, posted_invoice_id, posted_invoice_type, created_at, updated_at
       FROM invoice_drafts WHERE deleted_at IS NULL AND ${where.join(' AND ')} ORDER BY updated_at DESC`,
      params);
    const allProductIds = [...new Set(drafts.flatMap((d) => {
      const p = parsePayload({ ...d }).payload || {};
      return (p.items || []).map((it) => it.product_id).filter(Boolean);
    }))];
    const productMap = {};
    if (allProductIds.length) {
      const [prods] = await pool.query(`SELECT id, name FROM products WHERE id IN (${allProductIds.map(() => '?').join(',')})`, allProductIds);
      for (const p of prods) productMap[p.id] = p.name;
    }
    const result = drafts.map((d) => {
      const payload = parsePayload({ ...d }).payload || {};
      const itemsSummary = [];
      for (const it of payload.items || []) {
        const pid = it.product_id ?? null;
        if (pid) {
          itemsSummary.push({
            product_id: pid,
            name: productMap[pid] || `Product #${pid}`,
            quantity: parseInt(it.quantity ?? it.unit_quantity ?? 0, 10),
          });
        }
      }
      const { payload: _p, ...rest } = d;
      return { ...rest, items_summary: itemsSummary };
    });
    res.json(result);
  } catch (e) { next(e); }
});

// GET /api/invoice-drafts/:id
router.get('/:id', requirePerm('sale-invoice.view', 'purchase-invoice.view'), async (req, res, next) => {
  try {
    const draft = await resolveDraft(pool, req.params.id);
    if (!draft) return res.status(404).json({ message: 'Not found' });
    if (!canAccessDraft(req, draft)) return res.status(403).json({ message: 'This action is unauthorized.' });
    parsePayload(draft);
    const payload = draft.payload || {};
    const items = payload.items || [];
    const productIds = [...new Set(items.map((it) => it.product_id).filter(Boolean))];
    let products = [];
    if (productIds.length) {
      const [rows] = await pool.query(
        `SELECT p.*, b.name AS brand_name, c.name AS category_name, s.name AS supplier_name
         FROM products p
         LEFT JOIN brands b ON b.id = p.brand_id
         LEFT JOIN categories c ON c.id = p.category_id
         LEFT JOIN suppliers s ON s.id = p.supplier_id
         WHERE p.id IN (${productIds.map(() => '?').join(',')})`, productIds);
      const [batchRows] = await pool.query(
        `SELECT * FROM batches WHERE product_id IN (${productIds.map(() => '?').join(',')}) ORDER BY id`, productIds);
      const batchesByProduct = new Map();
      for (const b of batchRows) {
        if (!batchesByProduct.has(Number(b.product_id))) batchesByProduct.set(Number(b.product_id), []);
        batchesByProduct.get(Number(b.product_id)).push(b);
      }
      products = rows.map((p) => ({
        ...p,
        brand: p.brand_name ? { name: p.brand_name } : null,
        category: p.category_name ? { name: p.category_name } : null,
        supplier: p.supplier_name ? { name: p.supplier_name } : null,
        batches: batchesByProduct.get(Number(p.id)) || [],
      }));
    }
    const productsKeyed = new Map(products.map((p) => [Number(p.id), p]));
    for (const item of items) {
      const pid = item.product_id ?? null;
      const prod = pid ? productsKeyed.get(Number(pid)) : null;
      if (prod) {
        if (!item.product_name) item.product_name = prod.name;
        if (!item.product) {
          item.product = {
            id: prod.id, name: prod.name, unit_sale_price: prod.unit_sale_price,
            pack_purchase_price: prod.pack_purchase_price, pack_size: prod.pack_size,
            quantity: prod.quantity, narcotic: prod.narcotic,
          };
        }
      }
    }
    draft.payload = payload;
    const annotations = { party_valid: true, party_warning: null, item_issues: {} };
    if (SALE_TYPES.includes(draft.type)) {
      const customerId = payload.customer_id ?? null;
      if (customerId) {
        const [c] = await pool.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [customerId]);
        if (!c.length) {
          annotations.party_valid = false;
          annotations.party_warning = 'The selected customer no longer exists.';
        }
      }
      items.forEach((item, idx) => {
        const productId = item.product_id ?? null;
        const product = productId ? productsKeyed.get(Number(productId)) : null;
        const batchNo = item.batch_number ?? item.batch ?? null;
        const batch = (product && batchNo)
          ? (product.batches || []).find((b) => String(b.batch_number) === String(batchNo)) : null;
        const lineIssues = [];
        if (!product) {
          lineIssues.push('Product no longer exists in catalogue.');
        } else {
          const reqQty = parseInt(item.quantity ?? 0, 10);
          if (batch) {
            const batchQty = parseInt(batch.quantity ?? 0, 10);
            if (reqQty > batchQty) lineIssues.push(`Batch only has ${batchQty} units available (requested ${reqQty}).`);
          } else if (reqQty > parseInt(product.quantity ?? 0, 10)) {
            lineIssues.push(`Product only has ${product.quantity ?? 0} units in stock (requested ${reqQty}).`);
          }
        }
        if (lineIssues.length) annotations.item_issues[idx] = lineIssues;
      });
    } else if (draft.type === 'purchase') {
      const supplierId = payload.supplier_id ?? null;
      if (supplierId) {
        const [s] = await pool.query('SELECT id FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
        if (!s.length) {
          annotations.party_valid = false;
          annotations.party_warning = 'The selected supplier no longer exists.';
        }
      }
      items.forEach((item, idx) => {
        const productId = item.product_id ?? null;
        if (productId && !productsKeyed.has(Number(productId))) {
          annotations.item_issues[idx] = ['Product no longer exists in catalogue.'];
        }
      });
    }
    res.json({ draft: serialize(draft), products, annotations });
  } catch (e) { next(e); }
});

// POST /api/invoice-drafts
router.post('/', requirePerm('sale-invoice.create', 'purchase-invoice.create'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (!data.type || !ALL_TYPES.includes(data.type)) errors.type = ['The selected type is invalid.'];
    if (data.title && String(data.title).length > 255) errors.title = ['The title must not be greater than 255 characters.'];
    if (!data.payload || typeof data.payload !== 'object' || Array.isArray(data.payload)) errors.payload = ['The payload field is required.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const payload = data.payload;
    const validItems = (payload.items || []).filter((it) => it && it.product_id);
    if (!validItems.length) {
      return validationError(res, { items: ['Cannot hold invoice with zero products selected. Please add at least one product.'] });
    }
    const uuid = data.uuid || crypto.randomUUID();
    const [existing] = await pool.query('SELECT * FROM invoice_drafts WHERE uuid = ? AND deleted_at IS NULL LIMIT 1', [uuid]);
    if (existing.length) {
      const draft = existing[0];
      if (Number(draft.user_id) !== Number(req.user.id) && !isAdmin(req.user)) {
        return res.status(403).json({ message: 'Unauthorized draft access' });
      }
      // Audit 2026-12-17: POST-by-uuid rewrote a POSTED draft's payload
      // (PUT already refused); the held record must stay as posted.
      if (draft.status !== 'draft') {
        return res.status(422).json({ message: `Draft cannot be updated because its status is ${draft.status}.` });
      }
      // Redirect to update: same payload, version bump.
      parsePayload(draft);
      const partyName = await extractPartyName(pool, draft.type, payload);
      const totalAmount = extractTotalAmount(draft.type, payload);
      await pool.query(
        `UPDATE invoice_drafts SET payload = ?, party_name = ?, total_amount = ?, items_count = ?, version = version + 1 WHERE id = ?`,
        [JSON.stringify(payload), partyName, totalAmount, validItems.length, draft.id]);
      const [fresh] = await pool.query('SELECT * FROM invoice_drafts WHERE id = ? LIMIT 1', [draft.id]);
      return res.json(serialize(parsePayload(fresh[0])));
    }
    const partyName = await extractPartyName(pool, data.type, payload);
    const totalAmount = extractTotalAmount(data.type, payload);
    const title = data.title || defaultTitle(data.type, partyName, validItems.length);
    const [ins] = await pool.query(
      `INSERT INTO invoice_drafts (uuid, user_id, type, title, party_name, total_amount, items_count, version, payload, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 'draft')`,
      [uuid, req.user.id, data.type, title, partyName, totalAmount, validItems.length, JSON.stringify(payload)]);
    const [rows] = await pool.query('SELECT * FROM invoice_drafts WHERE id = ? LIMIT 1', [ins.insertId]);
    return res.status(201).json(serialize(parsePayload(rows[0])));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PUT /api/invoice-drafts/:id
router.put('/:id', requirePerm('sale-invoice.view', 'purchase-invoice.view'), async (req, res, next) => {
  try {
    const draft = await resolveDraft(pool, req.params.id);
    if (!draft) return res.status(404).json({ message: 'Not found' });
    if (!canAccessDraft(req, draft)) return res.status(403).json({ message: 'This action is unauthorized.' });
    const data = req.body || {};
    const errors = {};
    if (data.expected_version === undefined || data.expected_version === null) errors.expected_version = ['The expected version field is required.'];
    if (data.title && String(data.title).length > 255) errors.title = ['The title must not be greater than 255 characters.'];
    if (!data.payload || typeof data.payload !== 'object' || Array.isArray(data.payload)) errors.payload = ['The payload field is required.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    if (draft.status !== 'draft') {
      return res.status(422).json({ message: `Draft cannot be updated because its status is ${draft.status}.` });
    }
    if (Number(draft.version) !== Number(data.expected_version)) {
      return res.status(409).json({
        message: 'Draft conflict: this draft has been modified in another tab or session.',
        current_version: draft.version,
        draft: serialize(parsePayload(draft)),
      });
    }
    const payload = data.payload;
    const validItems = (payload.items || []).filter((it) => it && it.product_id);
    if (!validItems.length) {
      return validationError(res, { items: ['Cannot hold invoice with zero products selected. Please add at least one product.'] });
    }
    const partyName = await extractPartyName(pool, draft.type, payload);
    const totalAmount = extractTotalAmount(draft.type, payload);
    let title = draft.title;
    if (data.title !== undefined && data.title !== null) title = data.title;
    else if (!title) title = defaultTitle(draft.type, partyName, validItems.length);
    await pool.query(
      `UPDATE invoice_drafts SET payload = ?, party_name = ?, total_amount = ?, items_count = ?, version = version + 1, title = ? WHERE id = ?`,
      [JSON.stringify(payload), partyName, totalAmount, validItems.length, title, draft.id]);
    const [fresh] = await pool.query('SELECT * FROM invoice_drafts WHERE id = ? LIMIT 1', [draft.id]);
    res.json(serialize(parsePayload(fresh[0])));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// DELETE /api/invoice-drafts/:id
router.delete('/:id', requirePerm('sale-invoice.view', 'purchase-invoice.view'), async (req, res, next) => {
  try {
    const draft = await resolveDraft(pool, req.params.id);
    if (!draft) return res.status(404).json({ message: 'Not found' });
    if (!canAccessDraft(req, draft)) return res.status(403).json({ message: 'This action is unauthorized.' });
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await pool.query("UPDATE invoice_drafts SET status = 'discarded', deleted_at = ? WHERE id = ?", [now, draft.id]);
    res.json({ message: 'Draft discarded successfully' });
  } catch (e) { next(e); }
});

// POST /api/invoice-drafts/:id/post
router.post('/:id/post', requirePerm('sale-invoice.view', 'purchase-invoice.view'), async (req, res, next) => {
  try {
    const draft = await resolveDraft(pool, req.params.id);
    if (!draft) return res.status(404).json({ message: 'Not found' });
    if (!canAccessDraft(req, draft)) return res.status(403).json({ message: 'This action is unauthorized.' });
    if (draft.status === 'posted') {
      const isSale = String(draft.posted_invoice_type || '').includes('SaleInvoice');
      const table = isSale ? 'sale_invoices' : 'purchase_invoices';
      const [inv] = await pool.query(`SELECT posted_number FROM ${table} WHERE id = ? LIMIT 1`, [draft.posted_invoice_id]);
      return res.json({
        message: 'Invoice already posted',
        id: draft.posted_invoice_id,
        posted_number: inv[0]?.posted_number ?? null,
        already_posted: true,
      });
    }
    if (draft.status !== 'draft') {
      return res.status(422).json({ message: `Draft cannot be posted because its status is ${draft.status}.` });
    }
    parsePayload(draft);
    const payload = { ...(draft.payload || {}) };
    payload.draft_id = draft.id;
    // Gap #3: Rx details / manager override supplied at post time (the
    // held payload may predate them) forward into the create call, which
    // enforces server-side Rx validation like every other sale path.
    for (const k of ['doctor_name', 'patient_name', 'prescription_no',
      'prescription_upload_ids', 'rx_override', 'rx_override_reason',
      'rx_override_pin', 'clinical_override', 'clinical_override_reason',
      'clinical_override_pin', 'patient_age_years', 'is_pregnant',
      'supervisor_email', 'supervisor_password']) {
      if (req.body?.[k] !== undefined) payload[k] = req.body[k];
    }
    const isSale = SALE_TYPES.includes(draft.type);
    if (isSale) {
      if (!payload.date) payload.date = new Date().toISOString().slice(0, 10);
      if (!payload.sale_type) payload.sale_type = draft.type === 'sale_wholesale' ? 'wholesale' : 'retail';
    }
    const base = `http://127.0.0.1:${process.env.PORT || 3001}`;
    const target = isSale ? `${base}/api/sale-invoices` : `${base}/api/purchase-invoices`;
    let upstream;
    try {
      upstream = await fetch(target, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: req.headers.authorization || '',
          // Phase 0.3: forward the terminal credential so the posted
          // invoice is attributed to the counter that posted the draft.
          ...(req.headers['x-terminal-credential']
            ? { 'X-Terminal-Credential': req.headers['x-terminal-credential'] }
            : {}),
          // Phase 0.5: this request already holds the financial-mutation
          // queue + outer transaction (draft-post is a covered operation);
          // the inner create must not re-acquire the queue (deadlock) or
          // double-record. Per-boot marker — external clients cannot forge.
          [INTERNAL_HEADER]: INTERNAL_MARKER,
        },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      return res.status(503).json({ message: 'Invoice service unavailable for draft posting.' });
    }
    const body = await upstream.json().catch(() => ({}));
    return res.status(upstream.status).json(body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;

// Prescriptions report (2026-12-13): browse every prescription file
// ATTACHED to a sale invoice (staged/unattached uploads never appear),
// filtered by drug / patient / doctor / customer / invoice / date /
// source / controlled-only / file type. The drug filter is the point:
// "show me the prescription behind every ALP 5MG sale".
//
//   GET /api/reports/prescriptions            (report.prescriptions.view)
//   GET /api/reports/prescriptions/export.csv (report.prescriptions.export,
//                                              or .view — narcotics pattern)
//
// Permissions live in the PERMISSIONS array in server/src/seed.js.
//
// Controlled = products.narcotic = 'yes' OR drug_schedule = 'narcotic'
// (the two flags products.js keeps in sync; schedule_g/h are prescription
// drugs but are NOT labelled controlled in the product form).
//
// SQL is dialect-safe for SQLite + MySQL: plain LIKE with '!' as the
// ESCAPE character (a backslash escape differs between the dialects),
// LOWER() on both sides for case-insensitive text match, EXISTS instead
// of a join for the drug filter (no duplicate rows when an invoice has
// several matching lines), and matched drugs are fetched in a separate
// query and aggregated in JS (no GROUP_CONCAT dialect split).
const express = require('express');
const { pool } = require('../db');
const { authMiddleware, requirePerm } = require('../auth');
const { ensurePrescriptionsTable, prescriptionDisplayName, prescriptionDownloadName } = require('../services/prescriptions');
const { signedStorageUrl } = require('../services/signedUrls');

const router = express.Router();
router.use(authMiddleware);

const MAX_PER_PAGE = 100;
const DEFAULT_PER_PAGE = 25;
const MAX_DRUGS_PER_ROW = 20;
const CSV_MAX_ROWS = 5000;

// ---------- small value helpers (mirrors narcoticsReport.js) ----------
const isDateStr = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
};
function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const intOrNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const x = Number(v);
  return Number.isInteger(x) && x > 0 ? x : null;
};
const strOrNull = (v) => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};
const truthy = (v) => ['1', 'true', 'yes'].includes(String(v || '').trim().toLowerCase());
// LIKE pattern with user wildcards neutralised; '!' is the escape char in
// both dialects (ESCAPE '!'), unlike backslash.
const likePattern = (s) => `%${String(s).replace(/[!%_]/g, (c) => `!${c}`)}%`;
const likeClause = (col) => `LOWER(COALESCE(${col}, '')) LIKE LOWER(?) ESCAPE '!'`;

const CONTROLLED_SQL = "(LOWER(COALESCE(pr.narcotic, '')) = 'yes' OR LOWER(COALESCE(pr.drug_schedule, '')) = 'narcotic')";
const isControlled = (row) =>
  String(row.narcotic || '').toLowerCase() === 'yes' ||
  String(row.drug_schedule || '').toLowerCase() === 'narcotic';

// Parse + normalise the filter set shared by the list and the CSV export.
// Unknown enum values are ignored (report leniency, same as narcotics).
function parseFilters(query) {
  let from = isDateStr(query.from) ? query.from : null;
  let to = isDateStr(query.to) ? query.to : null;
  if (from && to && from > to) { const t = from; from = to; to = t; }
  const source = ['whatsapp', 'upload'].includes(String(query.source || '').toLowerCase())
    ? String(query.source).toLowerCase() : null;
  const fileType = ['image', 'pdf'].includes(String(query.file_type || '').toLowerCase())
    ? String(query.file_type).toLowerCase() : null;
  return {
    productId: intOrNull(query.product_id),
    q: strOrNull(query.q),
    patient: strOrNull(query.patient),
    doctor: strOrNull(query.doctor),
    customer: strOrNull(query.customer),
    customerId: intOrNull(query.customer_id),
    invoiceNo: strOrNull(query.invoice_no),
    from,
    to,
    source,
    controlledOnly: truthy(query.controlled_only),
    fileType,
  };
}

// Drug conditions for one invoice line (alias sii/pr). product_id + q +
// controlled_only must ALL hold on the SAME line, so they share one
// EXISTS. Returns null when no drug filter is active.
function drugConditions(f) {
  const conds = [];
  const params = [];
  if (f.productId) { conds.push('sii.product_id = ?'); params.push(f.productId); }
  if (f.q) { conds.push(likeClause('pr.name')); params.push(likePattern(f.q)); }
  if (f.controlledOnly) conds.push(CONTROLLED_SQL);
  return conds.length ? { conds, params } : null;
}

function buildWhere(f) {
  const where = ['p.sale_invoice_id IS NOT NULL'];
  const params = [];
  const drug = drugConditions(f);
  if (drug) {
    where.push(`EXISTS (SELECT 1 FROM sale_invoice_items sii
                          JOIN products pr ON pr.id = sii.product_id
                         WHERE sii.sale_invoice_id = si.id AND ${drug.conds.join(' AND ')})`);
    params.push(...drug.params);
  }
  if (f.patient) { where.push(likeClause('si.patient_name')); params.push(likePattern(f.patient)); }
  if (f.doctor) { where.push(likeClause('si.doctor_name')); params.push(likePattern(f.doctor)); }
  if (f.customer) { where.push(likeClause('c.name')); params.push(likePattern(f.customer)); }
  if (f.customerId) { where.push('si.customer_id = ?'); params.push(f.customerId); }
  if (f.invoiceNo) {
    // posted_no substring, or the numeric invoice id typed exactly.
    const asId = /^\d+$/.test(f.invoiceNo) ? Number(f.invoiceNo) : -1;
    where.push(`(${likeClause('si.posted_number')} OR si.id = ?)`);
    params.push(likePattern(f.invoiceNo), asId);
  }
  // Invoice-date range, never wrapping the column in a function.
  if (f.from) { where.push('si.date >= ?'); params.push(f.from); }
  if (f.to) { where.push('si.date < ?'); params.push(addDays(f.to, 1)); }
  if (f.source) { where.push('p.source = ?'); params.push(f.source); }
  if (f.fileType === 'image') where.push("p.mime_type LIKE 'image/%'");
  if (f.fileType === 'pdf') where.push("p.mime_type = 'application/pdf'");
  return { whereSql: where.join(' AND '), params };
}

const FROM_SQL = `FROM sale_invoice_prescriptions p
  JOIN sale_invoices si ON si.id = p.sale_invoice_id
  LEFT JOIN customers c ON c.id = si.customer_id
  LEFT JOIN users u ON u.id = p.uploaded_by`;

// Matched drugs for a page of invoices, fetched separately (no
// GROUP_CONCAT). With a drug filter active only the matching lines are
// returned; without one, all of the invoice's lines. Quantities are
// summed per product (same drug on several batch lines = one entry),
// capped per invoice with the full distinct count alongside.
async function fetchMatchedDrugs(invoiceIds, f) {
  const byInvoice = new Map();
  if (!invoiceIds.length) return byInvoice;
  const drug = drugConditions(f);
  const placeholders = invoiceIds.map(() => '?').join(',');
  const [rows] = await pool.query(
    `SELECT sii.sale_invoice_id, sii.product_id, sii.quantity,
            pr.name AS product_name, pr.narcotic, pr.drug_schedule
       FROM sale_invoice_items sii
       JOIN products pr ON pr.id = sii.product_id
      WHERE sii.sale_invoice_id IN (${placeholders})${drug ? ` AND ${drug.conds.join(' AND ')}` : ''}
      ORDER BY pr.name ASC, sii.id ASC`,
    [...invoiceIds, ...(drug ? drug.params : [])]);
  for (const row of rows) {
    const invId = Number(row.sale_invoice_id);
    if (!byInvoice.has(invId)) byInvoice.set(invId, new Map());
    const drugs = byInvoice.get(invId);
    const pid = Number(row.product_id);
    if (!drugs.has(pid)) {
      drugs.set(pid, {
        product_id: pid,
        name: row.product_name,
        qty: 0,
        controlled: isControlled(row),
      });
    }
    drugs.get(pid).qty += Number(row.quantity || 0);
  }
  return byInvoice;
}

function serializeRow(row, drugsMap) {
  const drugs = drugsMap ? [...drugsMap.values()] : [];
  const url = signedStorageUrl(row.stored_path);
  return {
    id: Number(row.id),
    sale_invoice_id: Number(row.sale_invoice_id),
    invoice_id: Number(row.sale_invoice_id),
    // Signed, short-lived: usable directly as an <img> src (same as the
    // per-invoice prescription list). thumb_url === url; no separate
    // thumbnail file is generated.
    url,
    thumb_url: url,
    original_name: row.original_name,
    display_name: prescriptionDisplayName(row.patient_name, row.customer_name, row.rx_index || 1),
    download_name: prescriptionDownloadName(row, prescriptionDisplayName(row.patient_name, row.customer_name, row.rx_index || 1)),
    mime_type: row.mime_type,
    size_bytes: Number(row.size_bytes || 0),
    source: row.source || 'upload',
    whatsapp_message_id: row.whatsapp_message_id ?? null,
    uploaded_by: row.uploaded_by ?? null,
    uploaded_by_name: row.uploaded_by_name ?? null,
    created_at: row.created_at ?? null,
    attached_at: row.attached_at ?? null,
    is_image: String(row.mime_type || '').startsWith('image/'),
    is_pdf: row.mime_type === 'application/pdf',
    invoice: {
      id: Number(row.sale_invoice_id),
      posted_no: row.posted_number,
      date: row.invoice_date ? String(row.invoice_date).slice(0, 10) : null,
      sale_type: row.sale_type,
      invoice_type: row.invoice_type,
      status: row.invoice_status,
    },
    posted_no: row.posted_number,
    invoice_date: row.invoice_date ? String(row.invoice_date).slice(0, 10) : null,
    sale_type: row.sale_type,
    invoice_type: row.invoice_type,
    patient_name: row.patient_name ?? null,
    doctor_name: row.doctor_name ?? null,
    customer_id: row.customer_id ?? null,
    customer_name: row.customer_name ?? null,
    matched_drugs: drugs.slice(0, MAX_DRUGS_PER_ROW),
    matched_drugs_count: drugs.length,
  };
}

async function fetchRows(f, limit, offset) {
  const { whereSql, params } = buildWhere(f);
  const [rows] = await pool.query(
    `SELECT p.id, p.sale_invoice_id, p.original_name, p.stored_path, p.mime_type,
            p.size_bytes, p.source, p.whatsapp_message_id, p.uploaded_by,
            p.created_at, p.attached_at,
            u.name AS uploaded_by_name,
            si.posted_number, si.date AS invoice_date, si.sale_type,
            si.invoice_type, si.status AS invoice_status,
            si.patient_name, si.doctor_name, si.customer_id,
            c.name AS customer_name,
            (SELECT COUNT(*) FROM sale_invoice_prescriptions p2
              WHERE p2.sale_invoice_id = p.sale_invoice_id AND p2.id <= p.id) AS rx_index
       ${FROM_SQL}
      WHERE ${whereSql}
      ORDER BY si.date DESC, p.id DESC
      LIMIT ? OFFSET ?`,
    [...params, limit, offset]);
  const drugsByInvoice = await fetchMatchedDrugs(
    [...new Set(rows.map((r) => Number(r.sale_invoice_id)))], f);
  return rows.map((r) => serializeRow(r, drugsByInvoice.get(Number(r.sale_invoice_id))));
}

// ============================================================================
// GET /reports/prescriptions
// Params: product_id, q (product-name search), patient, doctor, customer
// (name) / customer_id, invoice_no (posted_no substring or invoice id),
// from, to (invoice date, inclusive), source=whatsapp|upload,
// controlled_only=1, file_type=image|pdf, page, per_page (max 100).
// ============================================================================
router.get('/reports/prescriptions', requirePerm('report.prescriptions.view'), async (req, res, next) => {
  try {
    await ensurePrescriptionsTable();
    const f = parseFilters(req.query);
    const page = Math.max(1, intOrNull(req.query.page) || 1);
    const perPage = Math.min(MAX_PER_PAGE, Math.max(1, intOrNull(req.query.per_page) || DEFAULT_PER_PAGE));
    const { whereSql, params } = buildWhere(f);
    // One aggregate pass for the total + header counts over the FILTERED set.
    const [[agg]] = await pool.query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN p.source = 'whatsapp' THEN 1 ELSE 0 END) AS whatsapp_count,
              SUM(CASE WHEN p.source = 'whatsapp' THEN 0 ELSE 1 END) AS upload_count,
              SUM(CASE WHEN p.mime_type LIKE 'image/%' THEN 1 ELSE 0 END) AS image_count,
              SUM(CASE WHEN p.mime_type = 'application/pdf' THEN 1 ELSE 0 END) AS pdf_count,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM sale_invoice_items sii
                                      JOIN products pr ON pr.id = sii.product_id
                                     WHERE sii.sale_invoice_id = si.id AND ${CONTROLLED_SQL})
                       THEN 1 ELSE 0 END) AS controlled_count
         ${FROM_SQL}
        WHERE ${whereSql}`,
      params);
    const total = Number(agg.total || 0);
    const data = await fetchRows(f, perPage, (page - 1) * perPage);
    res.json({
      data,
      total,
      page,
      per_page: perPage,
      last_page: Math.max(1, Math.ceil(total / perPage)),
      summary: {
        total,
        whatsapp: Number(agg.whatsapp_count || 0),
        upload: Number(agg.upload_count || 0),
        images: Number(agg.image_count || 0),
        pdfs: Number(agg.pdf_count || 0),
        controlled: Number(agg.controlled_count || 0),
      },
    });
  } catch (e) { next(e); }
});

// ============================================================================
// GET /reports/prescriptions/export.csv — same filters, capped at
// CSV_MAX_ROWS. No signed file URLs in the CSV (they expire); the file
// name + invoice reference identify the prescription.
// ============================================================================
const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

router.get('/reports/prescriptions/export.csv',
  requirePerm('report.prescriptions.export', 'report.prescriptions.view'),
  async (req, res, next) => {
    try {
      await ensurePrescriptionsTable();
      const f = parseFilters(req.query);
      const rows = await fetchRows(f, CSV_MAX_ROWS, 0);
      const headers = ['Prescription ID', 'Invoice No', 'Invoice Date', 'Sale Type',
        'Patient', 'Doctor', 'Customer', 'Drugs', 'Source', 'Prescription Name', 'Original File Name',
        'File Type', 'Size (bytes)', 'Uploaded By', 'Uploaded At'];
      const lines = [headers.join(',')];
      for (const r of rows) {
        lines.push([
          r.id, r.posted_no, r.invoice_date, r.sale_type, r.patient_name,
          r.doctor_name, r.customer_name,
          r.matched_drugs.map((d) => `${d.name} x${d.qty}${d.controlled ? ' (controlled)' : ''}`).join('; '),
          r.source, r.display_name, r.original_name, r.mime_type, r.size_bytes,
          r.uploaded_by_name, r.created_at,
        ].map(csvCell).join(','));
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="prescriptions-report.csv"');
      // BOM so Excel reads UTF-8 names correctly.
      res.send(`\uFEFF${lines.join('\r\n')}\r\n`);
    } catch (e) { next(e); }
  });

module.exports = router;

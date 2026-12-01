// Narcotics & Controlled Drugs register — port of .NET ReportsController
// NarcoticsReport / NarcoticsReportPdf (native-win branch) and its
// BuildNarcoticsReportDataAsync builder.
//
// Pakistani Statutory Narcotics & Controlled Drugs Register
// (Drugs Act 1976 / Rule 13 & Schedule G — mandatory 3-year retention).
// One chronological running register per narcotic product (opening B/F,
// inward purchases, patient returns, dispensing, supplier returns,
// witnessed destruction/quarantine, audit adjustments) plus a dispensing
// (Rx compliance) register, a procurement register, a destruction &
// returns register, a stock ledger and an active-batch (FEFO) inventory.
//
// SPEED RULES (same as reports.js): date filters are direct ranges on DATE
// columns (`col >= ? AND col < ?`, second bound = to-date + 1 day); columns
// are NEVER wrapped in a function in SQL so the date/status indexes stay
// usable. /pdf returns print-friendly HTML (no PDF library in this Node
// backend) — an intentional substitution, not a real PDF.
//
// Permissions (add to the PERMISSIONS array in server/src/seed.js):
//   report.narcotics.view, report.narcotics.export
//
// Rx / doctor / patient meta editing reuses the existing endpoint
// PUT /api/sale-invoices/:saleInvoice/meta (permission
// report.sale-detail.edit) — there is no narcotics-specific meta endpoint
// in .NET either; its page posts to that same endpoint. The migration
// server/migrations/2026-12-01-narcotics-register.sql adds the three
// sale_invoices columns the .NET Rx form needs (patient_cnic,
// patient_address, pharmacist_name); until it is applied this builder
// selects NULL for them (mirrors .NET HasColumnAsync checks) instead of
// crashing.
const express = require('express');
const { pool } = require('../db');
const { authMiddleware, requirePerm } = require('../auth');
const { todayStr } = require('../helpers');

const router = express.Router();
router.use(authMiddleware);

// Default range: current month .. today (matches most Laravel methods).
function monthRange(req) {
  const monthStart = `${todayStr().slice(0, 8)}01`;
  return {
    from: isDateStr(req.query.from) ? req.query.from : monthStart,
    to: isDateStr(req.query.to) ? req.query.to : todayStr(),
  };
}
function swapRange(r) {
  if (r.from > r.to) { const t = r.from; r.from = r.to; r.to = t; }
  return r;
}

const PDF_MAX_ROWS = 2000; // cap for /pdf variants (matches reports.js)

// ---------- small value helpers (mirrors reports.js) ----------
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r1 = (v) => Math.round(n(v) * 10) / 10;
const int = (v) => Math.trunc(n(v)); // mirrors .NET (int) casts on quantities
const isDateStr = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const toPlus1 = (to) => addDays(to, 1);
const dateOnly = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));
const intOrNull = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const x = Number(v);
  return Number.isInteger(x) ? x : null;
};
const strOrNull = (v) => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};
const isWalkInName = (name) => typeof name === 'string' && /walk[\s\-_]*in/i.test(name.trim());

// "1×10" pack breakdown, e.g. 25 units of a 10-pack -> "2 Packs + 5 Units".
// Mirrors .NET FormatNarcoticPackBreakdown.
function packBreakdown(units, packSize) {
  const ps = Math.max(1, int(packSize) || 1);
  if (ps <= 1) return `${units} Units`;
  const sign = units < 0 ? '-' : '';
  const abs = Math.abs(units);
  const packs = Math.floor(abs / ps);
  const rem = abs % ps;
  if (packs > 0 && rem > 0) return `${sign}${packs} Packs + ${rem} Units`;
  if (packs > 0) return `${sign}${packs} Packs`;
  return `${sign}${rem} Units`;
}

// Disposal cause / method labels — same maps as server/src/routes/stockDisposals.js.
const CAUSES = {
  shelf_expiry: 'Shelf Expiry (Expired Batch)',
  breakage_damage: 'Physical Breakage / Packaging Damage',
  temperature_spoilage: 'Cold-Chain / Temperature Spoilage',
  customer_return_defect: 'Defective Customer Return',
  manufacturer_recall: 'Manufacturer / Regulatory Recall',
  water_pest_damage: 'Moisture / Pest Contamination',
  theft_shrinkage: 'Unrecoverable Shrinkage / Pilferage',
  other: 'Other Cause',
};
const METHODS = {
  incineration: 'High-Temperature Incineration',
  chemical_neutralization: 'Chemical Neutralization / Encapsulation',
  municipal_waste: 'Authorized Bio-Hazard / Municipal Waste',
  supplier_destruction: 'Handed to Supplier (No Credit)',
  drain_flush: 'Authorized Dilution & Drain Flush',
  quarantine_holding: 'In Quarantine Bay (Pending Destruction)',
  other: 'Other Method',
};
const labelOf = (map, key, fallback) => map[key] || (key ? String(key).replace(/_/g, ' ') : fallback);

// ---------- optional-column checks (mirrors .NET HasColumnAsync) ----------
// sale_invoices gained patient_cnic / patient_address / pharmacist_name in
// the 2026-12-01 narcotics migration; customers has no cnic column in Node.
let extraColsCache = null;
async function saleInvoiceExtraCols() {
  if (extraColsCache) return extraColsCache;
  const [rows] = await pool.query(
    `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_invoices'
       AND COLUMN_NAME IN ('patient_cnic', 'patient_address', 'pharmacist_name')`
  );
  const found = new Set(rows.map((r) => r.c));
  extraColsCache = {
    patientCnic: found.has('patient_cnic'),
    patientAddress: found.has('patient_address'),
    pharmacistName: found.has('pharmacist_name'),
  };
  return extraColsCache;
}

// ---------- print-friendly HTML (PDF substitution, mirrors reports.js) ----------
function esc(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
const fmtCell = (v) => {
  if (v === null || v === undefined || v === '') return '—';
  return esc(v);
};
function reportHtml({ title, subtitle, meta = [], tables = [], note = null }) {
  const metaHtml = meta.map((m) => `<div>${esc(m)}</div>`).join('');
  const tablesHtml = tables.map((t) => {
    const head = `<tr>${t.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr>`;
    const body = t.rows.map((r) => `<tr>${r.map((c) => `<td>${fmtCell(c)}</td>`).join('')}</tr>`).join('');
    const foot = t.footer
      ? `<tfoot><tr>${t.footer.map((c) => `<td>${fmtCell(c)}</td>`).join('')}</tr></tfoot>` : '';
    return `<h2>${esc(t.title)}</h2><table><thead>${head}</thead><tbody>${body}</tbody>${foot}</table>`;
  }).join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
    body{font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#111;margin:24px}
    h1{font-size:18px;margin:0 0 4px} h2{font-size:14px;margin:18px 0 6px}
    .sub{color:#444;margin:0 0 8px} .meta{color:#444;margin-bottom:8px} .note{color:#666;font-style:italic;margin-top:16px}
    table{border-collapse:collapse;width:100%}
    th,td{border:1px solid #999;padding:4px 6px;text-align:left;vertical-align:top}
    th{background:#eee} tfoot td{font-weight:bold;background:#f7f7f7}
    @media print{body{margin:0} button{display:none}}
    @page{size:A4 landscape;margin:12mm}
  </style></head><body>
  <h1>${esc(title)}</h1>${subtitle ? `<p class="sub">${esc(subtitle)}</p>` : ''}<div class="meta">${metaHtml}<div>Generated: ${esc(new Date().toISOString().slice(0, 16).replace('T', ' '))}</div></div>
  ${tablesHtml}${note ? `<p class="note">${esc(note)}</p>` : ''}
  <p class="note">Print-friendly HTML view — this backend has no PDF library, so the PDF download is served as a printable HTML page. Use the browser print dialog to save as PDF.</p>
  </body></html>`;
}
function sendHtml(res, html) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}

// IN-list placeholders for a list of ids.
const inList = (ids) => ids.map(() => '?').join(',');

// ============================================================================
// BUILDER — mirrors .NET BuildNarcoticsReportDataAsync
// Filters: from, to (default current month .. today, swapped when reversed),
// productId (single narcotic product), doctorId (exact) / doctor (text match
// on doctor name or PMDC). The doctor filter narrows dispensing rows and
// the dispensing quantities in the stock ledger, so the chronological
// register stays consistent with the dispensing tab; procurement,
// destruction and returns are unaffected by it.
// ============================================================================
async function buildNarcoticsReport({ from, to, productId, doctorId, doctorText }) {
  const toP = toPlus1(to);
  const todayDt = todayStr();
  const extra = await saleInvoiceExtraCols();

  const [[setting]] = await pool.query('SELECT * FROM settings ORDER BY id ASC LIMIT 1');
  const storeLicense = {
    store_name: setting?.store_name ?? 'Karobar Pharmacy',
    license_number: setting?.license_number ?? null,
    address: setting?.address ?? null,
    phone_number: setting?.phone_number ?? null,
    retention_rule: 'Mandatory 3-Year Statutory Retention (Drugs Act 1976 / Rule 13 & Schedule G)',
  };

  // All narcotic products (the filter options), then the target subset.
  const [allNarcoticProducts] = await pool.query(
    `SELECT p.*, b.name AS brand_name, s.name AS supplier_name
     FROM products p
     LEFT JOIN brands b ON b.id = p.brand_id
     LEFT JOIN suppliers s ON s.id = p.supplier_id
     WHERE LOWER(COALESCE(p.narcotic, '')) = 'yes'
     ORDER BY p.name ASC`
  );
  const narcoticOptions = allNarcoticProducts.map((p) => ({
    id: n(p.id),
    name: p.name ?? null,
    product_code: p.product_code ?? null,
    formulation: p.formulation ?? null,
    brand_name: p.brand_name ?? null,
    pack_size: Math.max(1, int(p.pack_size) || 1),
  }));
  const targetProducts = productId
    ? allNarcoticProducts.filter((p) => n(p.id) === productId)
    : allNarcoticProducts;
  const targetIds = targetProducts.map((p) => n(p.id));

  const emptySummary = {
    total_narcotic_products: allNarcoticProducts.length,
    active_batches_count: 0,
    opening_units_total: 0,
    total_units_on_hand: 0,
    units_purchased: 0,
    purchase_invoices_count: 0,
    units_dispensed: 0,
    dispensing_invoices_count: 0,
    compliant_sales_count: 0,
    full_cnsa_compliant_count: 0,
    missing_rx_sales_count: 0,
    compliance_rate: 100.0,
    units_returned_by_customers: 0,
    units_returned_to_suppliers: 0,
    units_disposed: 0,
    disposal_vouchers_count: 0,
    witnessed_disposals_count: 0,
  };
  const empty = () => ({
    period: { from, to },
    store_license: storeLicense,
    summary: emptySummary,
    chronological_register: [],
    product_registers: [],
    stock_ledger: [],
    dispensing_register: [],
    procurement_register: [],
    destruction_and_returns: [],
    batch_inventory: [],
    narcotic_products: narcoticOptions,
  });
  if (targetIds.length === 0) return empty();

  // 1. Preload all batches for target narcotic products.
  const [allBatches] = await pool.query(
    `SELECT b.*, p.name AS product_name, p.product_code, p.formulation, p.pack_size, p.rack AS product_rack, br.name AS brand_name
     FROM batches b
     INNER JOIN products p ON p.id = b.product_id
     LEFT JOIN brands br ON br.id = p.brand_id
     WHERE b.product_id IN (${inList(targetIds)})
     ORDER BY CASE WHEN b.expiry_date IS NULL THEN 1 ELSE 0 END ASC, b.expiry_date ASC`,
    targetIds
  );
  const batchExpiryLookup = new Map(); // pid -> Map(batchNo -> expiry)
  const productBatchesMap = new Map(); // pid -> Map(batchNo -> {batch_number, expiry_date, quantity})
  for (const pid of targetIds) {
    batchExpiryLookup.set(pid, new Map());
    productBatchesMap.set(pid, new Map());
  }
  for (const b of allBatches) {
    const pid = n(b.product_id);
    const bNum = String(b.batch_number ?? '').trim();
    const expStr = dateOnly(b.expiry_date);
    const bQty = int(b.quantity);
    if (!bNum) continue;
    if (expStr && !batchExpiryLookup.get(pid).has(bNum)) batchExpiryLookup.get(pid).set(bNum, expStr);
    if (bQty > 0) {
      productBatchesMap.get(pid).set(bNum, { batch_number: bNum, expiry_date: expStr, quantity: bQty });
    }
  }
  for (const b of allBatches) {
    const pid = n(b.product_id);
    const bNum = String(b.batch_number ?? '').trim();
    if (!bNum || productBatchesMap.get(pid).size !== 0) continue;
    productBatchesMap.get(pid).set(bNum, {
      batch_number: bNum, expiry_date: dateOnly(b.expiry_date), quantity: int(b.quantity),
    });
  }
  function registerBatchSeen(pid, bNum, expStr) {
    if (!bNum) return expStr;
    const lookup = batchExpiryLookup.get(pid);
    const map = productBatchesMap.get(pid);
    if (!expStr && lookup.has(bNum)) expStr = lookup.get(bNum);
    else if (expStr && !lookup.has(bNum)) lookup.set(bNum, expStr);
    if (!map.has(bNum)) {
      map.set(bNum, { batch_number: bNum, expiry_date: expStr, quantity: 0 });
    } else if (expStr && !map.get(bNum).expiry_date) {
      map.get(bNum).expiry_date = expStr;
    }
    return expStr;
  }

  // Doctor filter fragments (dispensing SQL + sales quantity maps).
  const doctorConds = [];
  const doctorParams = [];
  if (doctorId) { doctorConds.push('si.doctor_id = ?'); doctorParams.push(doctorId); }
  if (doctorText) {
    doctorConds.push('(si.doctor_name LIKE ? OR si.doctor_pmdc LIKE ? OR doc.name LIKE ?)');
    const like = `%${doctorText}%`;
    doctorParams.push(like, like, like);
  }
  const doctorSql = doctorConds.length ? ` AND ${doctorConds.join(' AND ')}` : '';

  // 2. Dispensing Register (sale_invoice_items for narcotic products).
  const [saleItems] = await pool.query(
    `SELECT sii.id, sii.sale_invoice_id, sii.product_id, sii.batch_number, sii.expiry, sii.pack_size,
            sii.quantity, sii.bonus,
            p.name AS product_name, p.product_code, p.formulation, p.pack_size AS prod_pack_size, br.name AS brand_name,
            si.posted_number, si.date, si.sale_type, si.doctor_name, si.patient_name,
            si.doctor_pmdc, si.doctor_hospital,
            ${extra.patientCnic ? 'si.patient_cnic' : 'NULL'} AS patient_cnic,
            ${extra.patientAddress ? 'si.patient_address' : 'NULL'} AS patient_address,
            si.prescription_no,
            ${extra.pharmacistName ? 'si.pharmacist_name' : 'NULL'} AS pharmacist_name,
            c.name AS customer_name, c.phone AS customer_phone, c.address AS customer_address,
            c.tax_number AS customer_tax_number,
            u.name AS user_name,
            doc.name AS doc_rel_name, doc.pmdc_number AS doc_rel_pmdc, doc.hospital_clinic AS doc_rel_hospital
     FROM sale_invoice_items sii
     INNER JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     INNER JOIN products p ON p.id = sii.product_id
     LEFT JOIN brands br ON br.id = p.brand_id
     LEFT JOIN customers c ON c.id = si.customer_id
     LEFT JOIN users u ON u.id = si.user_id
     LEFT JOIN doctors doc ON doc.id = si.doctor_id
     WHERE sii.product_id IN (${inList(targetIds)})
       AND si.date >= ? AND si.date < ?
       AND (si.status IS NULL OR si.status != 'reversed')${doctorSql}
     ORDER BY p.name ASC, si.date ASC, si.id ASC, sii.id ASC`,
    [...targetIds, from, toP, ...doctorParams]
  );
  const dispensingRegister = [];
  for (const it of saleItems) {
    const pid = n(it.product_id);
    const packSize = Math.max(1, int(it.pack_size) > 0 ? int(it.pack_size) : int(it.prod_pack_size) || 1);
    let doctorName = strOrNull(it.doctor_name) || strOrNull(it.doc_rel_name);
    let doctorPmdc = strOrNull(it.doctor_pmdc) || strOrNull(it.doc_rel_pmdc);
    let doctorHospital = strOrNull(it.doctor_hospital) || strOrNull(it.doc_rel_hospital);
    const patientName = strOrNull(it.patient_name);
    const patientCnic = strOrNull(it.patient_cnic);
    const patientAddress = strOrNull(it.patient_address);
    const rxNo = strOrNull(it.prescription_no);
    const pharmName = strOrNull(it.pharmacist_name);
    const custName = strOrNull(it.customer_name);
    const custCnic = null; // Node customers table has no cnic column
    const custPhone = strOrNull(it.customer_phone);
    const custAddr = strOrNull(it.customer_address);
    const custLic = strOrNull(it.customer_tax_number);
    const saleType = String(it.sale_type ?? 'retail').trim().toLowerCase();

    const isWalkIn = !custName || isWalkInName(custName);
    const effPatient = patientName || (!isWalkIn ? custName : '');
    const effCnic = patientCnic || custCnic;
    const effContact = effCnic
      ? (custPhone && effCnic !== custPhone ? `${effCnic} / ${custPhone}` : effCnic)
      : custPhone;
    const effAddr = patientAddress || custAddr;
    const effPharm = pharmName || strOrNull(it.user_name) || 'Qualified Pharmacist';

    const isRxCompliant = saleType === 'wholesale' ? !isWalkIn : (!!doctorName && !!effPatient);
    const hasFullCnsa = saleType === 'wholesale'
      ? (!isWalkIn && (!!effAddr || !!custLic))
      : (isRxCompliant && !!doctorPmdc && !!effContact);

    let bNum = strOrNull(it.batch_number) || '';
    let expStr = dateOnly(it.expiry);
    expStr = registerBatchSeen(pid, bNum, expStr);

    const qty = int(it.quantity);
    const bonus = int(it.bonus);
    const totalOut = qty + bonus;
    const postedNo = it.posted_number ?? '-';

    dispensingRegister.push({
      id: n(it.id),
      sale_invoice_id: n(it.sale_invoice_id),
      posted_number: postedNo,
      prescription_no: rxNo || postedNo,
      raw_prescription_no: rxNo,
      date: dateOnly(it.date),
      sale_type: saleType,
      doctor_name: doctorName,
      doctor_pmdc: doctorPmdc,
      doctor_hospital: doctorHospital,
      patient_name: effPatient || null,
      raw_patient_name: patientName,
      patient_cnic: effCnic || null,
      patient_contact: effContact || null,
      patient_address: effAddr || null,
      raw_patient_address: patientAddress,
      customer_name: custName || 'Walk-in Patient',
      customer_phone: custPhone,
      dispensed_by: effPharm,
      raw_pharmacist_name: pharmName,
      is_rx_compliant: isRxCompliant,
      has_full_cnsa_particulars: hasFullCnsa,
      product_id: pid,
      product_name: it.product_name ?? '-',
      product_code: it.product_code ?? '-',
      formulation: it.formulation ?? null,
      brand_name: it.brand_name ?? '-',
      batch_number: bNum || '-',
      expiry: expStr,
      pack_size: packSize,
      quantity: qty,
      bonus,
      total_units_out: totalOut,
      pack_breakdown: packBreakdown(totalOut, packSize),
    });
  }

  // 3. Procurement Register (purchase_invoice_items for narcotic products).
  const [purchaseItems] = await pool.query(
    `SELECT pii.id, pii.purchase_invoice_id, pii.product_id, pii.batch, pii.expiry, pii.pack_size,
            pii.pack_quantity, pii.quantity, pii.unit_bonus,
            p.name AS product_name, p.product_code, p.formulation, p.pack_size AS prod_pack_size, br.name AS brand_name,
            pi.posted_number, pi.invoice_number, pi.posted_date,
            s.name AS supplier_name, s.phone AS supplier_phone, s.address AS supplier_address,
            s.tax_number AS supplier_tax_number
     FROM purchase_invoice_items pii
     INNER JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
     INNER JOIN products p ON p.id = pii.product_id
     LEFT JOIN brands br ON br.id = p.brand_id
     LEFT JOIN suppliers s ON s.id = pi.supplier_id
     WHERE pii.product_id IN (${inList(targetIds)})
       AND pi.posted_date >= ? AND pi.posted_date < ?
       AND (pi.status IS NULL OR pi.status != 'reversed')
     ORDER BY p.name ASC, pi.posted_date ASC, pi.id ASC, pii.id ASC`,
    [...targetIds, from, toP]
  );
  const procurementRegister = [];
  for (const it of purchaseItems) {
    const pid = n(it.product_id);
    const packSize = Math.max(1, int(it.pack_size) > 0 ? int(it.pack_size) : int(it.prod_pack_size) || 1);
    let bNum = strOrNull(it.batch) || '';
    let expStr = registerBatchSeen(pid, bNum, dateOnly(it.expiry));
    const qty = int(it.quantity);
    const invNo = strOrNull(it.invoice_number);
    procurementRegister.push({
      id: n(it.id),
      purchase_invoice_id: n(it.purchase_invoice_id),
      posted_number: it.posted_number ?? '-',
      invoice_number: invNo || '-',
      date: dateOnly(it.posted_date),
      supplier_name: it.supplier_name ?? '-',
      supplier_phone: strOrNull(it.supplier_phone),
      supplier_address: strOrNull(it.supplier_address),
      supplier_license_or_tax: strOrNull(it.supplier_tax_number),
      product_id: pid,
      product_name: it.product_name ?? '-',
      product_code: it.product_code ?? '-',
      formulation: it.formulation ?? null,
      brand_name: it.brand_name ?? '-',
      batch_number: bNum || '-',
      expiry: expStr,
      pack_size: packSize,
      pack_quantity: int(it.pack_quantity),
      quantity: qty,
      unit_bonus: int(it.unit_bonus),
      total_units_in: qty,
      pack_breakdown: packBreakdown(qty, packSize),
    });
  }

  // 4. Disposals, sale returns, purchase returns & standalone stock adjustments.
  const [disposalItems] = await pool.query(
    `SELECT sdi.id, sdi.product_id, sdi.batch_number, sdi.expiry_date, sdi.dispose_qty,
            p.name AS product_name, p.product_code, p.formulation, p.pack_size,
            sd.id AS disposal_id, sd.disposal_number, sd.disposal_date, sd.status, sd.cause, sd.disposal_method,
            sd.reference_no, sd.witness_name, sd.witness_designation,
            uc.name AS creator_name, ud.name AS disposer_name
     FROM stock_disposal_items sdi
     INNER JOIN stock_disposals sd ON sd.id = sdi.stock_disposal_id
     INNER JOIN products p ON p.id = sdi.product_id
     LEFT JOIN users uc ON uc.id = sd.created_by
     LEFT JOIN users ud ON ud.id = sd.disposed_by
     WHERE sdi.product_id IN (${inList(targetIds)})
       AND sd.disposal_date >= ? AND sd.disposal_date < ?
       AND sd.status IN ('quarantined', 'disposed')
     ORDER BY sdi.id ASC`,
    [...targetIds, from, toP]
  );
  const [saleReturnItems] = await pool.query(
    `SELECT sri.id, sri.product_id, sri.batch_number, sri.expiry, sri.unit_return_quantity,
            p.name AS product_name, p.product_code, p.formulation, p.pack_size,
            sr.id AS return_id, sr.posted_number, sr.date,
            c.name AS customer_name, c.phone AS customer_phone, c.address AS customer_address,
            si.posted_number AS orig_inv_no, si.doctor_name, si.patient_name
     FROM sale_return_items sri
     INNER JOIN sale_returns sr ON sr.id = sri.sale_return_id
     INNER JOIN products p ON p.id = sri.product_id
     LEFT JOIN customers c ON c.id = sr.customer_id
     LEFT JOIN sale_invoices si ON si.id = sr.sale_invoice_id
     WHERE sri.product_id IN (${inList(targetIds)})
       AND sr.date >= ? AND sr.date < ?
     ORDER BY sri.id ASC`,
    [...targetIds, from, toP]
  );
  const [purchaseReturnItems] = await pool.query(
    `SELECT pri.id, pri.product_id, pri.batch, pri.expiry, pri.return_unit_quantity,
            p.name AS product_name, p.product_code, p.formulation, p.pack_size,
            pr.id AS return_id, pr.posted_number, pr.date,
            s.name AS supplier_name, s.phone AS supplier_phone, s.address AS supplier_address,
            pi.posted_number AS orig_grn_no
     FROM purchase_return_items pri
     INNER JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
     INNER JOIN products p ON p.id = pri.product_id
     LEFT JOIN suppliers s ON s.id = pr.supplier_id
     LEFT JOIN purchase_invoices pi ON pi.id = pr.purchase_invoice_id
     WHERE pri.product_id IN (${inList(targetIds)})
       AND pr.date >= ? AND pr.date < ?
     ORDER BY pri.id ASC`,
    [...targetIds, from, toP]
  );
  const [dispAdjRows] = await pool.query(
    'SELECT DISTINCT stock_adjustment_id FROM stock_disposals WHERE stock_adjustment_id IS NOT NULL'
  );
  const dispAdjIds = new Set(dispAdjRows.map((r) => n(r.stock_adjustment_id)).filter((x) => x > 0));
  const [adjustmentItemsRaw] = await pool.query(
    `SELECT sai.id, sai.product_id, sai.diff_qty, sai.stock_adjustment_id,
            p.name AS product_name, p.product_code, p.formulation, p.pack_size,
            sa.posted_number, sa.posted_date, sa.note
     FROM stock_adjustment_items sai
     INNER JOIN stock_adjustments sa ON sa.id = sai.stock_adjustment_id
     INNER JOIN products p ON p.id = sai.product_id
     WHERE sai.product_id IN (${inList(targetIds)})
       AND sa.posted_date >= ? AND sa.posted_date < ?
     ORDER BY sai.id ASC`,
    [...targetIds, from, toP]
  );
  const adjustmentItems = adjustmentItemsRaw.filter((a) => !dispAdjIds.has(n(a.stock_adjustment_id)));

  const destructionAndReturns = [];
  for (const di of disposalItems) {
    const pid = n(di.product_id);
    const packSize = Math.max(1, int(di.pack_size) || 1);
    const witnessName = strOrNull(di.witness_name);
    const witnessDesig = strOrNull(di.witness_designation);
    const qty = int(di.dispose_qty);
    let bNum = strOrNull(di.batch_number) || '';
    let expStr = registerBatchSeen(pid, bNum, dateOnly(di.expiry_date));
    const status = di.status ?? '';
    const cause = di.cause ?? '';
    const method = di.disposal_method ?? '';
    const causeLabel = labelOf(CAUSES, cause, 'Controlled Destruction');
    const methodLabel = labelOf(METHODS, method, '');
    destructionAndReturns.push({
      row_key: `DISP-${n(di.id)}`,
      event_type: status === 'quarantined' ? 'QUARANTINE' : 'DESTRUCTION',
      direction: 'OUT',
      document_id: n(di.disposal_id),
      document_number: di.disposal_number ?? '-',
      date: dateOnly(di.disposal_date),
      product_id: pid,
      product_name: di.product_name ?? '-',
      product_code: di.product_code ?? '-',
      formulation: di.formulation ?? '-',
      batch_number: bNum || '-',
      expiry: expStr,
      quantity: qty,
      pack_breakdown: packBreakdown(qty, packSize),
      party_or_authority: methodLabel ? `${causeLabel} • ${methodLabel}` : causeLabel,
      witness_name: witnessName,
      witness_designation: witnessDesig,
      reference_no: strOrNull(di.reference_no),
      status: status || 'disposed',
      is_witness_compliant: !!witnessName,
      handled_by: strOrNull(di.disposer_name) || strOrNull(di.creator_name) || 'Qualified Pharmacist',
    });
  }
  for (const sri of saleReturnItems) {
    const pid = n(sri.product_id);
    const packSize = Math.max(1, int(sri.pack_size) || 1);
    const qty = int(sri.unit_return_quantity);
    let bNum = strOrNull(sri.batch_number) || '';
    let expStr = registerBatchSeen(pid, bNum, dateOnly(sri.expiry));
    const origInv = strOrNull(sri.orig_inv_no);
    const custName = strOrNull(sri.customer_name) || 'Patient Return';
    const patName = strOrNull(sri.patient_name);
    destructionAndReturns.push({
      row_key: `SR-${n(sri.id)}`,
      event_type: 'PATIENT_RETURN',
      direction: 'IN',
      document_id: n(sri.return_id),
      document_number: sri.posted_number ?? '-',
      date: dateOnly(sri.date),
      product_id: pid,
      product_name: sri.product_name ?? '-',
      product_code: sri.product_code ?? '-',
      formulation: sri.formulation ?? '-',
      batch_number: bNum || '-',
      expiry: expStr,
      quantity: qty,
      pack_breakdown: packBreakdown(qty, packSize),
      party_or_authority: origInv ? `${custName} (Against Inv: ${origInv})` : custName,
      witness_name: strOrNull(sri.doctor_name),
      witness_designation: patName ? `Patient: ${patName}` : null,
      reference_no: origInv,
      status: 'completed',
      is_witness_compliant: true,
      handled_by: 'Pharmacy Counter',
    });
  }
  for (const pri of purchaseReturnItems) {
    const pid = n(pri.product_id);
    const packSize = Math.max(1, int(pri.pack_size) || 1);
    const qty = int(pri.return_unit_quantity);
    let bNum = strOrNull(pri.batch) || '';
    let expStr = registerBatchSeen(pid, bNum, dateOnly(pri.expiry));
    const origGrn = strOrNull(pri.orig_grn_no);
    const supName = strOrNull(pri.supplier_name) || 'Authorized Distributor';
    destructionAndReturns.push({
      row_key: `PR-${n(pri.id)}`,
      event_type: 'SUPPLIER_RETURN',
      direction: 'OUT',
      document_id: n(pri.return_id),
      document_number: pri.posted_number ?? '-',
      date: dateOnly(pri.date),
      product_id: pid,
      product_name: pri.product_name ?? '-',
      product_code: pri.product_code ?? '-',
      formulation: pri.formulation ?? '-',
      batch_number: bNum || '-',
      expiry: expStr,
      quantity: qty,
      pack_breakdown: packBreakdown(qty, packSize),
      party_or_authority: origGrn ? `${supName} (Ref GRN: ${origGrn})` : supName,
      witness_name: null,
      witness_designation: null,
      reference_no: origGrn,
      status: 'completed',
      is_witness_compliant: true,
      handled_by: 'Procurement Pharmacist',
    });
  }
  destructionAndReturns.sort((a, b) => {
    if (a.product_name !== b.product_name) return a.product_name < b.product_name ? -1 : 1;
    return (a.date || '') < (b.date || '') ? -1 : 1;
  });

  // 5. Stock Ledger (Opening -> Inward -> Outward -> Closing).
  // Closing is derived from live on-hand quantity minus movements after the
  // period; opening = closing - net period movement (mirrors .NET).
  async function qtyMap(sql, params) {
    const [rows] = await pool.query(sql, params);
    const map = new Map();
    for (const r of rows) map.set(n(r.product_id), int(r.qty));
    return map;
  }
  const inIds = inList(targetIds);
  const purchInPeriod = await qtyMap(
    `SELECT pii.product_id, COALESCE(SUM(pii.quantity), 0) AS qty FROM purchase_invoice_items pii
     INNER JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
     WHERE pii.product_id IN (${inIds}) AND pi.posted_date >= ? AND pi.posted_date < ?
       AND (pi.status IS NULL OR pi.status != 'reversed') GROUP BY pii.product_id`,
    [...targetIds, from, toP]);
  const purchAfterPeriod = await qtyMap(
    `SELECT pii.product_id, COALESCE(SUM(pii.quantity), 0) AS qty FROM purchase_invoice_items pii
     INNER JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
     WHERE pii.product_id IN (${inIds}) AND pi.posted_date > ?
       AND (pi.status IS NULL OR pi.status != 'reversed') GROUP BY pii.product_id`,
    [...targetIds, to]);
  const salesInPeriod = await qtyMap(
    `SELECT sii.product_id, COALESCE(SUM(COALESCE(sii.quantity, 0) + COALESCE(sii.bonus, 0)), 0) AS qty
     FROM sale_invoice_items sii INNER JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     LEFT JOIN doctors doc ON doc.id = si.doctor_id
     WHERE sii.product_id IN (${inIds}) AND si.date >= ? AND si.date < ?
       AND (si.status IS NULL OR si.status != 'reversed')${doctorSql} GROUP BY sii.product_id`,
    [...targetIds, from, toP, ...doctorParams]);
  const salesAfterPeriod = await qtyMap(
    `SELECT sii.product_id, COALESCE(SUM(COALESCE(sii.quantity, 0) + COALESCE(sii.bonus, 0)), 0) AS qty
     FROM sale_invoice_items sii INNER JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     LEFT JOIN doctors doc ON doc.id = si.doctor_id
     WHERE sii.product_id IN (${inIds}) AND si.date > ?
       AND (si.status IS NULL OR si.status != 'reversed')${doctorSql} GROUP BY sii.product_id`,
    [...targetIds, to, ...doctorParams]);
  const saleRetInPeriod = await qtyMap(
    `SELECT sri.product_id, COALESCE(SUM(sri.unit_return_quantity), 0) AS qty
     FROM sale_return_items sri INNER JOIN sale_returns sr ON sr.id = sri.sale_return_id
     WHERE sri.product_id IN (${inIds}) AND sr.date >= ? AND sr.date < ? GROUP BY sri.product_id`,
    [...targetIds, from, toP]);
  const saleRetAfterPeriod = await qtyMap(
    `SELECT sri.product_id, COALESCE(SUM(sri.unit_return_quantity), 0) AS qty
     FROM sale_return_items sri INNER JOIN sale_returns sr ON sr.id = sri.sale_return_id
     WHERE sri.product_id IN (${inIds}) AND sr.date > ? GROUP BY sri.product_id`,
    [...targetIds, to]);
  const purchRetInPeriod = await qtyMap(
    `SELECT pri.product_id, COALESCE(SUM(pri.return_unit_quantity), 0) AS qty
     FROM purchase_return_items pri INNER JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
     WHERE pri.product_id IN (${inIds}) AND pr.date >= ? AND pr.date < ? GROUP BY pri.product_id`,
    [...targetIds, from, toP]);
  const purchRetAfterPeriod = await qtyMap(
    `SELECT pri.product_id, COALESCE(SUM(pri.return_unit_quantity), 0) AS qty
     FROM purchase_return_items pri INNER JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
     WHERE pri.product_id IN (${inIds}) AND pr.date > ? GROUP BY pri.product_id`,
    [...targetIds, to]);
  const dispInPeriod = await qtyMap(
    `SELECT sdi.product_id, COALESCE(SUM(sdi.dispose_qty), 0) AS qty
     FROM stock_disposal_items sdi INNER JOIN stock_disposals sd ON sd.id = sdi.stock_disposal_id
     WHERE sdi.product_id IN (${inIds}) AND sd.disposal_date >= ? AND sd.disposal_date < ?
       AND sd.status IN ('quarantined', 'disposed') GROUP BY sdi.product_id`,
    [...targetIds, from, toP]);
  const dispAfterPeriod = await qtyMap(
    `SELECT sdi.product_id, COALESCE(SUM(sdi.dispose_qty), 0) AS qty
     FROM stock_disposal_items sdi INNER JOIN stock_disposals sd ON sd.id = sdi.stock_disposal_id
     WHERE sdi.product_id IN (${inIds}) AND sd.disposal_date > ?
       AND sd.status IN ('quarantined', 'disposed') GROUP BY sdi.product_id`,
    [...targetIds, to]);
  const adjInByProduct = new Map();
  for (const a of adjustmentItems) {
    const pid = n(a.product_id);
    adjInByProduct.set(pid, (adjInByProduct.get(pid) || 0) + int(a.diff_qty));
  }
  const [adjAfterRaw] = await pool.query(
    `SELECT sai.product_id, sai.diff_qty, sai.stock_adjustment_id
     FROM stock_adjustment_items sai INNER JOIN stock_adjustments sa ON sa.id = sai.stock_adjustment_id
     WHERE sai.product_id IN (${inIds}) AND sa.posted_date > ?`,
    [...targetIds, to]
  );
  const adjAfterByProduct = new Map();
  for (const a of adjAfterRaw) {
    if (dispAdjIds.has(n(a.stock_adjustment_id))) continue;
    const pid = n(a.product_id);
    adjAfterByProduct.set(pid, (adjAfterByProduct.get(pid) || 0) + int(a.diff_qty));
  }
  const get = (map, pid) => map.get(pid) || 0;

  const stockLedger = [];
  const productMetaMap = new Map();
  for (const p of targetProducts) {
    const pid = n(p.id);
    const packSize = Math.max(1, int(p.pack_size) || 1);
    const currentQty = int(p.quantity);
    const afterNet = get(purchAfterPeriod, pid) + get(saleRetAfterPeriod, pid)
      - get(salesAfterPeriod, pid) - get(purchRetAfterPeriod, pid)
      - get(dispAfterPeriod, pid) + get(adjAfterByProduct, pid);
    const closingQty = currentQty - afterNet;
    const purchasedQty = get(purchInPeriod, pid);
    const saleReturnQty = get(saleRetInPeriod, pid);
    const dispensedQty = get(salesInPeriod, pid);
    const purchReturnQty = get(purchRetInPeriod, pid);
    const disposedQty = get(dispInPeriod, pid);
    const adjustedQty = adjInByProduct.get(pid) || 0;
    const periodNet = purchasedQty + saleReturnQty - dispensedQty - purchReturnQty - disposedQty + adjustedQty;
    const openingQty = closingQty - periodNet;

    const batchesList = [...productBatchesMap.get(pid).values()].map((b) => {
      const exp = b.expiry_date || batchExpiryLookup.get(pid).get(b.batch_number) || null;
      const bq = int(b.quantity);
      return {
        batch_number: b.batch_number,
        expiry_date: exp,
        quantity: bq,
        pack_breakdown: bq > 0 ? packBreakdown(bq, packSize) : null,
      };
    });
    const batchesSummary = batchesList.length > 0
      ? batchesList.map((b) => b.batch_number + (b.expiry_date ? ` (Exp: ${b.expiry_date})` : '')).join(' | ')
      : '—';

    const row = {
      product_id: pid,
      product_code: p.product_code ?? '-',
      product_name: p.name ?? null,
      formulation: p.formulation ?? '-',
      brand_name: p.brand_name ?? '-',
      supplier_name: p.supplier_name ?? '-',
      rack: strOrNull(p.rack) || 'Double-Lock Vault',
      pack_size: packSize,
      batches_list: batchesList,
      batches_summary: batchesSummary,
      opening_qty: openingQty,
      opening_pack_breakdown: packBreakdown(openingQty, packSize),
      purchased_qty: purchasedQty,
      sale_return_qty: saleReturnQty,
      dispensed_qty: dispensedQty,
      purchase_return_qty: purchReturnQty,
      disposed_qty: disposedQty,
      adjusted_qty: adjustedQty,
      closing_qty: closingQty,
      closing_pack_breakdown: packBreakdown(closingQty, packSize),
      current_on_hand: currentQty,
    };
    stockLedger.push(row);
    productMetaMap.set(pid, row);
  }

  // 6. Chronological Running Register & Per-Product Registers.
  const rawEventsByProduct = new Map(targetIds.map((id) => [id, []]));
  for (const prRow of procurementRegister) {
    const pid = prRow.product_id;
    const invNo = prRow.invoice_number;
    const lic = prRow.supplier_license_or_tax;
    const bonus = prRow.unit_bonus;
    rawEventsByProduct.get(pid).push({
      sort_date: prRow.date || from,
      sort_order: 10,
      sort_id: prRow.id,
      event_type: 'PURCHASE_IN',
      event_label: 'INWARD PURCHASE (GRN)',
      date: prRow.date,
      voucher_number: prRow.posted_number,
      reference_no: invNo !== '-' ? `Bill: ${invNo}` : null,
      document_path: prRow.purchase_invoice_id > 0 ? `/purchase-invoices/${prRow.purchase_invoice_id}` : null,
      sale_invoice_id: null,
      party_type: 'SUPPLIER',
      party_name: prRow.supplier_name,
      party_cnic_or_phone: prRow.supplier_phone,
      party_address: prRow.supplier_address,
      party_license: lic,
      doctor_name: 'Authorized Distributor Supply',
      doctor_pmdc: lic ? `Lic/NTN: ${lic}` : null,
      doctor_hospital: null,
      batch_number: prRow.batch_number,
      expiry: prRow.expiry,
      qty_in: prRow.total_units_in,
      qty_out: 0,
      pharmacist_name: 'Store / Receiving Pharmacist',
      is_rx_compliant: true,
      remarks: bonus > 0 ? `Includes ${bonus} bonus units` : 'Verified against Supplier Invoice',
    });
  }
  for (const sri of saleReturnItems) {
    const pid = n(sri.product_id);
    const dt = dateOnly(sri.date) || from;
    let bNum = strOrNull(sri.batch_number) || '';
    let exp = dateOnly(sri.expiry);
    if (!exp && bNum) exp = batchExpiryLookup.get(pid).get(bNum) || null;
    const origInv = strOrNull(sri.orig_inv_no);
    rawEventsByProduct.get(pid).push({
      sort_date: dt,
      sort_order: 20,
      sort_id: n(sri.id),
      event_type: 'PATIENT_RETURN_IN',
      event_label: 'PATIENT RETURN (IN)',
      date: dt,
      voucher_number: sri.posted_number ?? '-',
      reference_no: origInv ? `Orig Inv: ${origInv}` : null,
      document_path: `/sale-returns/${n(sri.return_id)}`,
      sale_invoice_id: null,
      party_type: 'PATIENT_RETURN',
      party_name: strOrNull(sri.patient_name) || strOrNull(sri.customer_name) || 'Patient Return',
      party_cnic_or_phone: strOrNull(sri.customer_phone),
      party_address: strOrNull(sri.customer_address),
      party_license: null,
      doctor_name: strOrNull(sri.doctor_name) || 'Return against Rx',
      doctor_pmdc: null,
      doctor_hospital: null,
      batch_number: bNum || '-',
      expiry: exp,
      qty_in: int(sri.unit_return_quantity),
      qty_out: 0,
      pharmacist_name: 'Dispensing Pharmacist',
      is_rx_compliant: true,
      remarks: 'Returned to Narcotics Cabinet',
    });
  }
  for (const drRow of dispensingRegister) {
    const pid = drRow.product_id;
    const isRx = drRow.is_rx_compliant === true;
    rawEventsByProduct.get(pid).push({
      sort_date: drRow.date || from,
      sort_order: 30,
      sort_id: drRow.id,
      event_type: 'DISPENSED_OUT',
      event_label: drRow.sale_type === 'wholesale' ? 'WHOLESALE SUPPLY (OUT)' : 'PATIENT DISPENSING (OUT)',
      date: drRow.date,
      voucher_number: drRow.posted_number,
      reference_no: drRow.raw_prescription_no ? `Rx #: ${drRow.raw_prescription_no}` : `Inv: ${drRow.posted_number}`,
      raw_prescription_no: drRow.raw_prescription_no,
      document_path: drRow.sale_invoice_id > 0 ? `/sale-invoices/${drRow.sale_invoice_id}` : null,
      sale_invoice_id: drRow.sale_invoice_id,
      sale_type: drRow.sale_type,
      party_type: 'PATIENT',
      party_name: drRow.patient_name || drRow.customer_name,
      raw_patient_name: drRow.raw_patient_name,
      party_cnic_or_phone: drRow.patient_contact,
      raw_patient_cnic: drRow.patient_cnic,
      party_address: drRow.patient_address,
      raw_patient_address: drRow.raw_patient_address,
      party_license: null,
      doctor_name: drRow.doctor_name,
      doctor_pmdc: drRow.doctor_pmdc,
      doctor_hospital: drRow.doctor_hospital,
      batch_number: drRow.batch_number,
      expiry: drRow.expiry,
      qty_in: 0,
      qty_out: drRow.total_units_out,
      pharmacist_name: drRow.dispensed_by,
      raw_pharmacist_name: drRow.raw_pharmacist_name,
      is_rx_compliant: isRx,
      has_full_cnsa_particulars: drRow.has_full_cnsa_particulars === true,
      remarks: isRx ? 'Dispensed on RMP Prescription' : 'MISSING DOCTOR / PATIENT RX DETAILS',
    });
  }
  for (const pri of purchaseReturnItems) {
    const pid = n(pri.product_id);
    const dt = dateOnly(pri.date) || from;
    let bNum = strOrNull(pri.batch) || '';
    let exp = dateOnly(pri.expiry);
    if (!exp && bNum) exp = batchExpiryLookup.get(pid).get(bNum) || null;
    const origGrn = strOrNull(pri.orig_grn_no);
    rawEventsByProduct.get(pid).push({
      sort_date: dt,
      sort_order: 40,
      sort_id: n(pri.id),
      event_type: 'SUPPLIER_RETURN_OUT',
      event_label: 'RETURN TO SUPPLIER (OUT)',
      date: dt,
      voucher_number: pri.posted_number ?? '-',
      reference_no: origGrn ? `GRN: ${origGrn}` : null,
      document_path: `/purchase-returns/${n(pri.return_id)}`,
      sale_invoice_id: null,
      party_type: 'SUPPLIER_RETURN',
      party_name: strOrNull(pri.supplier_name) || 'Authorized Supplier',
      party_cnic_or_phone: strOrNull(pri.supplier_phone),
      party_address: strOrNull(pri.supplier_address),
      party_license: null,
      doctor_name: 'Returned to Distributor',
      doctor_pmdc: null,
      doctor_hospital: null,
      batch_number: bNum || '-',
      expiry: exp,
      qty_in: 0,
      qty_out: int(pri.return_unit_quantity),
      pharmacist_name: 'Procurement Pharmacist',
      is_rx_compliant: true,
      remarks: 'Returned to Authorized Distributor',
    });
  }
  for (const di of disposalItems) {
    const pid = n(di.product_id);
    const dt = dateOnly(di.disposal_date) || from;
    const witnessName = strOrNull(di.witness_name);
    const witnessDesig = strOrNull(di.witness_designation);
    let bNum = strOrNull(di.batch_number) || '';
    let exp = dateOnly(di.expiry_date);
    if (!exp && bNum) exp = batchExpiryLookup.get(pid).get(bNum) || null;
    const status = di.status ?? '';
    const refNo = strOrNull(di.reference_no);
    rawEventsByProduct.get(pid).push({
      sort_date: dt,
      sort_order: 50,
      sort_id: n(di.id),
      event_type: status === 'quarantined' ? 'QUARANTINE_OUT' : 'DESTRUCTION_OUT',
      event_label: status === 'quarantined' ? 'QUARANTINE LOCK (OUT)' : 'WITNESSED DESTRUCTION (OUT)',
      date: dt,
      voucher_number: di.disposal_number ?? '-',
      reference_no: refNo ? `Ref: ${refNo}` : null,
      document_path: `/stock-disposals/${n(di.disposal_id)}`,
      sale_invoice_id: null,
      party_type: 'DESTRUCTION',
      party_name: di.cause ?? '',
      party_cnic_or_phone: null,
      party_address: null,
      party_license: null,
      doctor_name: witnessName ? `Witness: ${witnessName}` : 'Witness Pending',
      doctor_pmdc: witnessDesig,
      doctor_hospital: null,
      batch_number: bNum || '-',
      expiry: exp,
      qty_in: 0,
      qty_out: int(di.dispose_qty),
      pharmacist_name: strOrNull(di.disposer_name) || strOrNull(di.creator_name) || 'Qualified Pharmacist',
      is_rx_compliant: !!witnessName,
      remarks: witnessName ? `Witnessed by ${witnessName}` : 'Witness signature required',
    });
  }
  for (const ai of adjustmentItems) {
    const pid = n(ai.product_id);
    const diff = int(ai.diff_qty);
    if (diff === 0) continue;
    const dt = dateOnly(ai.posted_date) || from;
    const meta = productMetaMap.get(pid);
    const prodBatches = meta.batches_list;
    const adjBatchNo = prodBatches.length === 1 ? prodBatches[0].batch_number
      : (prodBatches.length > 0 ? meta.batches_summary : '-');
    const adjExpiry = prodBatches.length === 1 ? prodBatches[0].expiry_date : null;
    rawEventsByProduct.get(pid).push({
      sort_date: dt,
      sort_order: diff > 0 ? 25 : 55,
      sort_id: n(ai.id),
      event_type: 'ADJUSTMENT',
      event_label: diff > 0 ? 'AUDIT GAIN (IN)' : 'AUDIT SHORTAGE (OUT)',
      date: dt,
      voucher_number: ai.posted_number ?? '-',
      reference_no: null,
      document_path: `/stock-adjustments/${n(ai.stock_adjustment_id)}`,
      sale_invoice_id: null,
      party_type: 'ADJUSTMENT',
      party_name: 'Physical Stock Verification',
      party_cnic_or_phone: null,
      party_address: strOrNull(ai.note),
      party_license: null,
      doctor_name: 'Internal Pharmacy Audit',
      doctor_pmdc: null,
      doctor_hospital: null,
      batches_list: prodBatches,
      batch_number: adjBatchNo,
      expiry: adjExpiry,
      qty_in: diff > 0 ? diff : 0,
      qty_out: diff < 0 ? Math.abs(diff) : 0,
      pharmacist_name: 'Supervising Pharmacist',
      is_rx_compliant: true,
      remarks: strOrNull(ai.note) || 'Physical stock adjustment',
    });
  }

  const chronologicalRegister = [];
  const productRegisters = [];
  let serialNo = 1;
  let productSectionNo = 1;
  for (const prod of targetProducts) {
    const pid = n(prod.id);
    const meta = productMetaMap.get(pid);
    const packSize = Math.max(1, int(prod.pack_size) || 1);
    const openingQty = meta.opening_qty;
    const closingQty = meta.closing_qty;
    const prodBatches = meta.batches_list;
    const prodBatchesSummary = meta.batches_summary;

    const events = rawEventsByProduct.get(pid).slice().sort((a, b) => {
      if (a.sort_date !== b.sort_date) return a.sort_date < b.sort_date ? -1 : 1;
      if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
      return a.sort_id - b.sort_id;
    });

    let runningBalance = openingQty;
    const productEntries = [];
    let productSerialNo = 1;
    const openBatchNo = prodBatches.length === 1 ? prodBatches[0].batch_number
      : (prodBatches.length > 0 ? prodBatchesSummary : '—');
    const openExpiry = prodBatches.length === 1 ? prodBatches[0].expiry_date : null;

    if (openingQty !== 0 || events.length > 0 || productId || closingQty !== 0) {
      const openRow = {
        row_key: `OPEN-${pid}`,
        serial_no: serialNo++,
        product_serial_no: productSerialNo++,
        is_opening_row: true,
        date: from,
        event_type: 'OPENING_BF',
        event_label: 'OPENING BALANCE B/F',
        voucher_number: 'B/F',
        reference_no: 'Opening Stock in Vault',
        document_path: null,
        sale_invoice_id: null,
        product_id: pid,
        product_name: prod.name ?? null,
        product_code: prod.product_code ?? '-',
        formulation: prod.formulation ?? '-',
        brand_name: prod.brand_name ?? '-',
        pack_size: packSize,
        party_type: 'OPENING',
        party_name: 'Brought Forward Physical Balance',
        party_cnic_or_phone: null,
        party_address: meta.rack,
        doctor_name: '—',
        doctor_pmdc: null,
        doctor_hospital: null,
        batches_list: prodBatches,
        batch_number: openBatchNo,
        expiry: openExpiry,
        qty_in: 0,
        qty_out: 0,
        running_balance: runningBalance,
        running_pack_breakdown: packBreakdown(runningBalance, packSize),
        pharmacist_name: 'Verified B/F',
        is_rx_compliant: true,
        remarks: 'Opening Balance Brought Forward',
      };
      chronologicalRegister.push(openRow);
      productEntries.push(openRow);
    }

    for (const ev of events) {
      const qIn = int(ev.qty_in);
      const qOut = int(ev.qty_out);
      runningBalance += qIn - qOut;
      let evBatchNo = ev.batch_number;
      let evExpiry = ev.expiry || null;
      if (evBatchNo !== '-' && !evExpiry) evExpiry = batchExpiryLookup.get(pid).get(evBatchNo) || null;
      const entryRow = {
        ...ev,
        row_key: `${ev.event_type}-${pid}-${ev.sort_id}`,
        serial_no: serialNo++,
        product_serial_no: productSerialNo++,
        is_opening_row: false,
        product_id: pid,
        product_name: prod.name ?? null,
        product_code: prod.product_code ?? '-',
        formulation: prod.formulation ?? '-',
        brand_name: prod.brand_name ?? '-',
        pack_size: packSize,
        batch_number: evBatchNo,
        expiry: evExpiry,
        qty_in_breakdown: qIn > 0 ? packBreakdown(qIn, packSize) : null,
        qty_out_breakdown: qOut > 0 ? packBreakdown(qOut, packSize) : null,
        running_balance: runningBalance,
        running_pack_breakdown: packBreakdown(runningBalance, packSize),
      };
      delete entryRow.sort_date;
      delete entryRow.sort_order;
      delete entryRow.sort_id;
      chronologicalRegister.push(entryRow);
      productEntries.push(entryRow);
    }

    const adjQ = meta.adjusted_qty;
    const totalInForProd = meta.purchased_qty + meta.sale_return_qty + Math.max(0, adjQ);
    const totalOutForProd = meta.dispensed_qty + meta.purchase_return_qty + meta.disposed_qty + Math.abs(Math.min(0, adjQ));
    productRegisters.push({
      product_section_no: productSectionNo++,
      product_id: pid,
      product_code: prod.product_code ?? '-',
      product_name: prod.name ?? null,
      formulation: prod.formulation ?? '-',
      brand_name: prod.brand_name ?? '-',
      supplier_name: prod.supplier_name ?? '-',
      rack: meta.rack,
      pack_size: packSize,
      batches_list: prodBatches,
      batches_summary: prodBatchesSummary,
      opening_qty: openingQty,
      opening_pack_breakdown: packBreakdown(openingQty, packSize),
      purchased_qty: meta.purchased_qty,
      sale_return_qty: meta.sale_return_qty,
      dispensed_qty: meta.dispensed_qty,
      purchase_return_qty: meta.purchase_return_qty,
      disposed_qty: meta.disposed_qty,
      adjusted_qty: adjQ,
      total_in_qty: totalInForProd,
      total_out_qty: totalOutForProd,
      closing_qty: runningBalance,
      closing_pack_breakdown: packBreakdown(runningBalance, packSize),
      entries_count: productEntries.length,
      entries: productEntries,
    });
  }

  // 7. Active Batch Inventory (FEFO traceability, zero monetary values).
  const batchInventory = allBatches
    .filter((b) => int(b.quantity) > 0)
    .map((b) => {
      const packSize = Math.max(1, int(b.pack_size) || 1);
      const expStr = dateOnly(b.expiry_date);
      let daysRem = null;
      if (expStr) daysRem = Math.floor((Date.parse(`${expStr}T00:00:00Z`) - Date.parse(`${todayDt}T00:00:00Z`)) / 86400000);
      const status = daysRem === null ? 'healthy'
        : (daysRem < 0 ? 'expired' : daysRem <= 90 ? 'critical' : daysRem <= 180 ? 'near_expiry' : 'healthy');
      const qty = int(b.quantity);
      const rack = strOrNull(b.rack) || strOrNull(b.product_rack) || 'Double-Lock Vault';
      return {
        id: n(b.id),
        product_id: n(b.product_id),
        product_name: b.product_name ?? '-',
        product_code: b.product_code ?? '-',
        formulation: b.formulation ?? '-',
        brand_name: b.brand_name ?? '-',
        pack_size: packSize,
        batch_number: strOrNull(b.batch_number) || '-',
        expiry_date: expStr,
        days_remaining: daysRem,
        expiry_status: status,
        quantity: qty,
        pack_breakdown: packBreakdown(qty, packSize),
        rack,
      };
    })
    .sort((a, b) => {
      if (a.product_name !== b.product_name) return a.product_name < b.product_name ? -1 : 1;
      return (a.expiry_date || '') < (b.expiry_date || '') ? -1 : 1;
    });

  // 8. Summary KPIs.
  const totalDispRows = dispensingRegister.length;
  const compliantRows = dispensingRegister.filter((r) => r.is_rx_compliant === true).length;
  const fullCnsaRows = dispensingRegister.filter((r) => r.has_full_cnsa_particulars === true).length;
  const missingRxRows = totalDispRows - compliantRows;
  const complianceRate = totalDispRows > 0 ? r1((compliantRows / totalDispRows) * 100) : 100.0;
  const uniqueDispVouchers = new Set(disposalItems.map((d) => n(d.disposal_id)).filter((x) => x > 0)).size;
  const witnessedDispVouchers = new Set(
    disposalItems.filter((d) => strOrNull(d.witness_name)).map((d) => n(d.disposal_id)).filter((x) => x > 0)
  ).size;

  return {
    period: { from, to },
    store_license: storeLicense,
    summary: {
      total_narcotic_products: targetProducts.length,
      active_batches_count: batchInventory.length,
      opening_units_total: stockLedger.reduce((a, s) => a + s.opening_qty, 0),
      total_units_on_hand: stockLedger.reduce((a, s) => a + s.closing_qty, 0),
      units_purchased: procurementRegister.reduce((a, p) => a + p.total_units_in, 0),
      purchase_invoices_count: new Set(procurementRegister.map((p) => p.purchase_invoice_id).filter((x) => x > 0)).size,
      units_dispensed: dispensingRegister.reduce((a, d) => a + d.total_units_out, 0),
      dispensing_invoices_count: new Set(dispensingRegister.map((d) => d.sale_invoice_id).filter((x) => x > 0)).size,
      compliant_sales_count: compliantRows,
      full_cnsa_compliant_count: fullCnsaRows,
      missing_rx_sales_count: missingRxRows,
      compliance_rate: complianceRate,
      units_returned_by_customers: saleReturnItems.reduce((a, s) => a + int(s.unit_return_quantity), 0),
      units_returned_to_suppliers: purchaseReturnItems.reduce((a, p) => a + int(p.return_unit_quantity), 0),
      units_disposed: disposalItems.reduce((a, d) => a + int(d.dispose_qty), 0),
      disposal_vouchers_count: uniqueDispVouchers,
      witnessed_disposals_count: witnessedDispVouchers,
    },
    chronological_register: chronologicalRegister,
    product_registers: productRegisters,
    stock_ledger: stockLedger,
    dispensing_register: dispensingRegister,
    procurement_register: procurementRegister,
    destruction_and_returns: destructionAndReturns,
    batch_inventory: batchInventory,
    narcotic_products: narcoticOptions,
  };
}

// ============================================================================
// GET /reports/narcotics — full register payload (same shape as .NET).
// Params: from, to (default current month .. today), product_id, doctor_id,
// doctor (free-text match on doctor name / PMDC).
// ============================================================================
router.get('/reports/narcotics', requirePerm('report.narcotics.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const data = await buildNarcoticsReport({
      ...range,
      productId: intOrNull(req.query.product_id),
      doctorId: intOrNull(req.query.doctor_id),
      doctorText: String(req.query.doctor || '').trim() || null,
    });
    res.json(data);
  } catch (e) { next(e); }
});

// ============================================================================
// GET /reports/narcotics/pdf — print-friendly HTML version of the same
// register (NOT a real PDF: no PDF library in this Node backend).
// Columns mirror the .NET PDF: #, Date, Drug / Product, Event / Voucher,
// Patient / Supplier, Doctor / RMP, Batch, In, Out, Balance.
// ============================================================================
router.get('/reports/narcotics/pdf', requirePerm('report.narcotics.export', 'report.narcotics.view'), async (req, res, next) => {
  try {
    const range = swapRange(monthRange(req));
    const data = await buildNarcoticsReport({
      ...range,
      productId: intOrNull(req.query.product_id),
      doctorId: intOrNull(req.query.doctor_id),
      doctorText: String(req.query.doctor || '').trim() || null,
    });
    const s = data.summary;
    const chrono = data.chronological_register.slice(0, PDF_MAX_ROWS);
    const rows = chrono.map((r) => [
      r.serial_no,
      r.date,
      r.product_name,
      `${r.event_label} (${r.voucher_number})`,
      r.party_name,
      r.doctor_name,
      r.batch_number,
      r.qty_in || '',
      r.qty_out || '',
      r.running_balance,
    ]);
    const total = data.chronological_register.length;
    sendHtml(res, reportHtml({
      title: 'Pakistani Statutory Narcotics & Controlled Drugs Register',
      subtitle: 'Drugs Act 1976 / Rule 13 & Schedule G — Mandatory 3-Year Retention',
      meta: [
        `Store: ${data.store_license.store_name}${data.store_license.license_number ? ` — License: ${data.store_license.license_number}` : ''}`,
        `Period: ${range.from} to ${range.to}`,
        `Controlled Products: ${s.total_narcotic_products} · Opening Units: ${s.opening_units_total} · Units Purchased: ${s.units_purchased} · Units Dispensed: ${s.units_dispensed} · Closing On Hand: ${s.total_units_on_hand} · Rx Compliance: ${s.compliance_rate}%`,
      ],
      tables: [{
        title: 'Chronological Narcotics Register',
        headers: ['#', 'Date', 'Drug / Product', 'Event / Voucher', 'Patient / Supplier', 'Doctor / RMP', 'Batch', 'In', 'Out', 'Balance'],
        rows,
      }],
      note: total > PDF_MAX_ROWS
        ? `Showing first ${PDF_MAX_ROWS} of ${total} register rows — refine the filters to see the rest.`
        : null,
    }));
  } catch (e) { next(e); }
});

module.exports = router;

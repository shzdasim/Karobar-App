'use strict';
// Purchase-invoice OCR review builder (Phase 1 backend).
// Matches parsed rows against the products table, checks duplicates,
// flags sale/purchase price changes, and builds the purchase-form
// prefill (initialData shape, like the PO-receive draft).
// NEVER posts/saves an invoice and NEVER creates a product: scan/review
// are read-only except explicit alias learning (human pick in review).
const { pool } = require('../../db');
const { normalizeName, matchLine, buildProductIndex, scoreCandidate } = require('./productMatch');
const learning = require('./learning');
const { applySpecialPrices, savedPackPrices } = require('./specialPrices');
const poMatch = require('./poMatch');
const crypto = require('crypto');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';

// Malik-confirmed Premier aliases (2026-12-23, Phase 0 data/aliases.json).
// Master pack sizes are stale; alias maps invoice name -> existing
// product, master rows unchanged. Seeded only when supplier 41 and the
// product both exist in THIS database (guarded, idempotent).
const SEED_ALIASES = [
  { supplier_id: 41, invoice_name_raw: 'ENSURE POWDER VANILLA 200GM', product_id: 5342 },
  { supplier_id: 41, invoice_name_raw: 'MUCAINE SUSP 150ML', product_id: 3848 },
  { supplier_id: 41, invoice_name_raw: 'NILSTAT DROPS 56ML 1S', product_id: 71 },
  { supplier_id: 41, invoice_name_raw: 'SKILAX 30ML DROPS', product_id: 4937 },
];

let schemaReady = null;
async function ensureOcrSchema() {
  if (schemaReady) return schemaReady;
  schemaReady = (async () => {
    if (isSqlite) {
      await pool.query(`CREATE TABLE IF NOT EXISTS ocr_product_aliases (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        supplier_id INTEGER NOT NULL,
        invoice_name_raw VARCHAR(255) NOT NULL,
        normalized VARCHAR(255) NOT NULL,
        product_id INTEGER NOT NULL,
        times_used INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT ocr_alias_supplier_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE,
        CONSTRAINT ocr_alias_product_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
      )`);
      await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS ocr_product_aliases_supplier_normalized_unique ON ocr_product_aliases ("supplier_id", "normalized")');
      // Phase 3: supplier layout templates + correction learning.
      await pool.query(`CREATE TABLE IF NOT EXISTS ocr_supplier_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        supplier_id INTEGER NOT NULL,
        format VARCHAR(32) NOT NULL,
        supplier_name_key VARCHAR(255) NULL,
        profile_json TEXT NULL,
        times_confirmed INTEGER NOT NULL DEFAULT 0,
        last_invoice_number VARCHAR(64) NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT ocr_template_supplier_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE
      )`);
      await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS ocr_supplier_templates_supplier_format_unique ON ocr_supplier_templates ("supplier_id", "format")');
      await pool.query('CREATE INDEX IF NOT EXISTS ocr_supplier_templates_name_key_index ON ocr_supplier_templates ("supplier_name_key")');
      await pool.query(`CREATE TABLE IF NOT EXISTS ocr_corrections (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        supplier_id INTEGER NOT NULL,
        normalized VARCHAR(255) NOT NULL,
        field VARCHAR(32) NOT NULL,
        scanned_value VARCHAR(255) NULL,
        corrected_value VARCHAR(255) NULL,
        times_seen INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT ocr_correction_supplier_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE
      )`);
      await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS ocr_corrections_unique ON ocr_corrections ("supplier_id", "normalized", "field", "scanned_value")');
    } else {
      await pool.query(`CREATE TABLE IF NOT EXISTS ocr_product_aliases (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        supplier_id BIGINT UNSIGNED NOT NULL,
        invoice_name_raw VARCHAR(255) NOT NULL,
        normalized VARCHAR(255) NOT NULL,
        product_id BIGINT UNSIGNED NOT NULL,
        times_used INT NOT NULL DEFAULT 0,
        last_used_at DATETIME NULL,
        created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY ocr_product_aliases_supplier_normalized_unique (supplier_id, normalized),
        KEY ocr_product_aliases_product_id_index (product_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await pool.query(`CREATE TABLE IF NOT EXISTS ocr_supplier_templates (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        supplier_id BIGINT UNSIGNED NOT NULL,
        format VARCHAR(32) NOT NULL,
        supplier_name_key VARCHAR(255) NULL,
        profile_json TEXT NULL,
        times_confirmed INT NOT NULL DEFAULT 0,
        last_invoice_number VARCHAR(64) NULL,
        created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY ocr_supplier_templates_supplier_format_unique (supplier_id, format),
        KEY ocr_supplier_templates_name_key_index (supplier_name_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await pool.query(`CREATE TABLE IF NOT EXISTS ocr_corrections (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        supplier_id BIGINT UNSIGNED NOT NULL,
        normalized VARCHAR(255) NOT NULL,
        field VARCHAR(32) NOT NULL,
        scanned_value VARCHAR(255) NULL,
        corrected_value VARCHAR(255) NULL,
        times_seen INT NOT NULL DEFAULT 1,
        created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY ocr_corrections_unique (supplier_id, normalized, field, scanned_value)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    }
    // Guarded seed: ids are from Malik's shop DB, so existence is not
    // enough — another shop's supplier 41 / product 5342 could be
    // something else entirely. Seed only when the supplier is a
    // Premier and the product name shares the invoice name's first
    // token (ENSURE/MUCAINE/NILSTAT/SKILAX).
    for (const a of SEED_ALIASES) {
      const [sup] = await pool.query('SELECT id, name FROM suppliers WHERE id = ? LIMIT 1', [a.supplier_id]);
      if (!sup.length || !/premier/i.test(String(sup[0].name || ''))) continue;
      const [prod] = await pool.query('SELECT id, name FROM products WHERE id = ? LIMIT 1', [a.product_id]);
      const firstToken = String(a.invoice_name_raw).split(/\s+/)[0];
      if (!prod.length || !String(prod[0].name || '').toUpperCase().includes(firstToken)) continue;
      const normalized = normalizeName(a.invoice_name_raw).raw;
      const [existing] = await pool.query(
        'SELECT id FROM ocr_product_aliases WHERE supplier_id = ? AND normalized = ? LIMIT 1',
        [a.supplier_id, normalized]);
      if (!existing.length) {
        await pool.query(
          'INSERT INTO ocr_product_aliases (supplier_id, invoice_name_raw, normalized, product_id) VALUES (?, ?, ?, ?)',
          [a.supplier_id, a.invoice_name_raw, normalized, a.product_id]);
      }
    }
  })().catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

async function loadAliases(supplierId) {
  const map = new Map();
  if (!supplierId) return map;
  await ensureOcrSchema();
  const [rows] = await pool.query(
    'SELECT normalized, product_id FROM ocr_product_aliases WHERE supplier_id = ?', [supplierId]);
  for (const r of rows) map.set(`${supplierId}|${r.normalized}`, Number(r.product_id));
  return map;
}

async function saveAlias(supplierId, invoiceName, productId) {
  await ensureOcrSchema();
  const [sup] = await pool.query('SELECT id FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
  if (!sup.length) { const e = new Error('Supplier not found'); e.status = 422; throw e; }
  const [prod] = await pool.query('SELECT id, name FROM products WHERE id = ? LIMIT 1', [productId]);
  if (!prod.length) { const e = new Error('Product not found'); e.status = 422; throw e; }
  const normalized = normalizeName(invoiceName).raw;
  const [existing] = await pool.query(
    'SELECT id FROM ocr_product_aliases WHERE supplier_id = ? AND normalized = ? LIMIT 1',
    [supplierId, normalized]);
  if (existing.length) {
    await pool.query(
      `UPDATE ocr_product_aliases SET invoice_name_raw = ?, product_id = ?,
         times_used = times_used + 1, last_used_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [String(invoiceName).slice(0, 255), productId, existing[0].id]);
  } else {
    await pool.query(
      'INSERT INTO ocr_product_aliases (supplier_id, invoice_name_raw, normalized, product_id, times_used, last_used_at) VALUES (?, ?, ?, ?, 1, CURRENT_TIMESTAMP)',
      [supplierId, String(invoiceName).slice(0, 255), normalized, productId]);
  }
  return { supplier_id: supplierId, invoice_name: invoiceName, normalized, product_id: productId, product_name: prod[0].name };
}

// ---- Supplier templates + correction learning (Phase 3) ---------------
function parseTemplateRow(row) {
  if (!row) return null;
  let profile = {};
  try { profile = JSON.parse(row.profile_json || '{}'); } catch (_) { profile = {}; }
  return {
    supplier_id: Number(row.supplier_id),
    format: row.format,
    supplier_name_key: row.supplier_name_key || null,
    profile,
    times_confirmed: Number(row.times_confirmed || 0),
    last_invoice_number: row.last_invoice_number || null,
    remembered: Number(row.times_confirmed || 0) > 0,
  };
}

async function loadTemplate(supplierId, format) {
  if (!supplierId || !format) return null;
  await ensureOcrSchema();
  const [rows] = await pool.query(
    'SELECT * FROM ocr_supplier_templates WHERE supplier_id = ? AND format = ? LIMIT 1',
    [supplierId, format]);
  return parseTemplateRow(rows[0]);
}

// Printed supplier name -> supplier, learned from a confirmed review.
// This is how "Premier Sales (Private) Limited" becomes PREMIER AGENCY
// with confidence 1 next time instead of a 0.60 guess.
async function loadTemplateByPrintedName(supplierName, format) {
  const key = learning.supplierNameKey(supplierName);
  if (!key) return null;
  await ensureOcrSchema();
  const [rows] = await pool.query(
    `SELECT t.*, s.name AS supplier_name FROM ocr_supplier_templates t
       JOIN suppliers s ON s.id = t.supplier_id
      WHERE t.supplier_name_key = ? ${format ? 'AND t.format = ?' : ''}
      ORDER BY t.times_confirmed DESC LIMIT 1`,
    format ? [key, format] : [key]);
  if (!rows.length) return null;
  return { ...parseTemplateRow(rows[0]), supplier_name: rows[0].supplier_name };
}

async function saveTemplate(supplierId, { format, supplierNamePrinted, invoice, rows }) {
  if (!supplierId || !format) return null;
  await ensureOcrSchema();
  const profile = learning.templateProfile({ format, invoice, rows });
  const nameKey = learning.supplierNameKey(supplierNamePrinted) || null;
  const [existing] = await pool.query(
    'SELECT id FROM ocr_supplier_templates WHERE supplier_id = ? AND format = ? LIMIT 1',
    [supplierId, format]);
  if (existing.length) {
    await pool.query(
      `UPDATE ocr_supplier_templates
          SET supplier_name_key = COALESCE(?, supplier_name_key),
              profile_json = ?, times_confirmed = times_confirmed + 1,
              last_invoice_number = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [nameKey, JSON.stringify(profile),
       invoice && invoice.number ? String(invoice.number).slice(0, 64) : null,
       existing[0].id]);
  } else {
    await pool.query(
      `INSERT INTO ocr_supplier_templates
         (supplier_id, format, supplier_name_key, profile_json, times_confirmed, last_invoice_number)
       VALUES (?, ?, ?, ?, 1, ?)`,
      [supplierId, format, nameKey, JSON.stringify(profile),
       invoice && invoice.number ? String(invoice.number).slice(0, 64) : null]);
  }
  return loadTemplate(supplierId, format);
}

async function loadCorrections(supplierId) {
  if (!supplierId) return [];
  await ensureOcrSchema();
  const [rows] = await pool.query(
    `SELECT normalized, field, scanned_value, corrected_value, times_seen
       FROM ocr_corrections WHERE supplier_id = ? ORDER BY times_seen DESC`,
    [supplierId]);
  return rows.map((r) => ({ ...r, times_seen: Number(r.times_seen || 1) }));
}

async function saveCorrections(supplierId, diffs) {
  // diffs: [{normalized, field, scanned_value, corrected_value}]
  let saved = 0;
  for (const d of diffs) {
    const [existing] = await pool.query(
      `SELECT id FROM ocr_corrections
        WHERE supplier_id = ? AND normalized = ? AND field = ?
          AND (scanned_value = ? OR (scanned_value IS NULL AND ? IS NULL))
        LIMIT 1`,
      [supplierId, d.normalized, d.field, d.scanned_value, d.scanned_value]);
    if (existing.length) {
      await pool.query(
        `UPDATE ocr_corrections SET corrected_value = ?,
           times_seen = times_seen + 1, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [d.corrected_value, existing[0].id]);
    } else {
      await pool.query(
        `INSERT INTO ocr_corrections
           (supplier_id, normalized, field, scanned_value, corrected_value, times_seen)
         VALUES (?, ?, ?, ?, ?, 1)`,
        [supplierId, d.normalized, d.field, d.scanned_value, d.corrected_value]);
    }
    saved += 1;
  }
  return saved;
}

/**
 * Learn from a human-confirmed review (Apply pressed). Saves the
 * supplier layout template, field corrections, and product aliases for
 * rows the human confirmed (changed pick, or a review/none preselect
 * they kept). Never posts an invoice, never creates a product.
 */
async function learnFromReview({ supplier_id, supplier_name_printed, format, invoice = {}, rows = [] }) {
  const supplierId = Number(supplier_id);
  if (!supplierId) { const e = new Error('supplier_id is required'); e.status = 422; throw e; }
  await ensureOcrSchema();
  const [sup] = await pool.query('SELECT id, name FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
  if (!sup.length) { const e = new Error('Supplier not found'); e.status = 422; throw e; }
  const finalRows = rows.map((r) => r.corrected || r);
  const template = await saveTemplate(supplierId, {
    format: format || 'unknown',
    supplierNamePrinted: supplier_name_printed,
    invoice, rows: finalRows,
  });
  const diffs = [];
  let aliasesSaved = 0;
  for (const r of rows) {
    const scanned = r.scanned || {};
    const corrected = r.corrected || r;
    const normalized = normalizeName(scanned.invoice_name || corrected.invoice_name || '').raw;
    for (const d of learning.diffCorrections(scanned, corrected)) {
      diffs.push({ normalized, ...d });
    }
    const productId = Number(corrected.product_id) || null;
    const confirmedPick = r.remember !== false && productId &&
      (String(scanned.product_id ?? '') !== String(productId) ||
       r.status === 'review' || r.status === 'none' || r.preselected);
    if (confirmedPick && corrected.invoice_name) {
      await saveAlias(supplierId, corrected.invoice_name, productId);
      aliasesSaved += 1;
    }
  }
  const correctionsSaved = await saveCorrections(supplierId, diffs);
  return {
    template: template && {
      format: template.format, times_confirmed: template.times_confirmed,
      profile: template.profile,
    },
    corrections_saved: correctionsSaved,
    aliases_saved: aliasesSaved,
  };
}

async function loadProducts() {
  const base = `SELECT p.id, p.name, p.product_code, p.brand_id, br.name AS brand,
            p.pack_size, p.pack_purchase_price, p.unit_purchase_price,
            p.pack_sale_price, p.unit_sale_price,
            p.whole_sale_pack_price, p.whole_sale_unit_price`;
  try {
    const [rows] = await pool.query(
      `${base}, p.avg_price, p.tax_gst_rate, p.tax_further_rate, p.tax_adv_rate,
            p.tax_fed_rate, p.tax_wht_rate, p.tax_gst_claimable
       FROM products p LEFT JOIN brands br ON br.id = p.brand_id`);
    return rows;
  } catch (_) {
    // Older DB without per-item tax columns yet: scan stays read-only
    // (no schema mutation); tax profile fields default to 0 downstream.
    const [rows] = await pool.query(
      `${base} FROM products p LEFT JOIN brands br ON br.id = p.brand_id`);
    return rows;
  }
}

// Supplier match by printed name: exact-ish token containment, never a
// blind guess — returns {id, name, confidence} or null (human picks).
function matchSupplier(supplierName, suppliers) {
  if (!supplierName) return null;
  const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ')
    .replace(/\bCOSM\b/g, 'COSMETICS').replace(/\bGSTORE\b/g, 'GENERAL STORE')
    .replace(/\bDISTRIBUTION\b/g, 'DISTRIBUTORS').replace(/\b(PRIVATE|PVT|LIMITED|LTD|THE)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const target = norm(supplierName);
  const GENERIC = new Set(['DISTRIBUTORS','DISTRIBUTOR','DISTRIBUTION','ENTERPRISES','PHARMA','PHARMACEUTICALS','PHARMACEUTICAL','AGENCY','SARGODHA','PAKISTAN','SALES','STORE','GENERAL','COSMETICS']);
  const tTokens = new Set(target.split(' ').filter((t) => t.length > 1));
  const lev = (a, b) => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    return d[a.length][b.length];
  };
  // Token match with spelling tolerance (ENTERPRISES~ENTERPRIZES,
  // DISTRIBUTORS~DISTRUBUTORS in the supplier master).
  const tokenHit = (t, tokens) => tokens.has(t) ||
    (t.length >= 6 && [...tokens].some((x) => Math.abs(x.length - t.length) <= 2 && lev(t, x) <= 2));
  let best = null;
  for (const s of suppliers) {
    const name = norm(s.name);
    if (name === target) return { id: Number(s.id), name: s.name, confidence: 1 };
    const tokens = new Set(name.split(' ').filter((t) => t.length > 1));
    const inter = [...tTokens].filter((t) => tokenHit(t, tokens)).length;
    const score = tTokens.size + tokens.size ? (2 * inter) / (tTokens.size + tokens.size) : 0;
    // Premier Sales (Private) Limited vs PREMIER AGENCY: one strong
    // shared token is evidence, not proof — surface with low confidence.
    // Generic words (DISTRIBUTORS/ENTERPRISES/...) never count as strong:
    // they matched AA DISTRIBUTORS / A Q ENTERPRISES over the real
    // Popular Pharma / Mudassar on 2026-12-23 invoices.
    const strongShared = [...tTokens].some((t) => t.length >= 5 && !GENERIC.has(t) && tokenHit(t, tokens));
    const conf = strongShared ? Math.max(score, 0.6) : score;
    if (!best || conf > best.confidence) best = { id: Number(s.id), name: s.name, confidence: conf };
  }
  return best && best.confidence >= 0.5 ? best : null;
}

async function findDuplicate(supplierId, invoiceNumber, total, date = null) {
  if (!supplierId) return null;
  const shape = (hit, severity, reason, exactTotal) => ({
    exists: true,
    id: Number(hit.id), posted_number: hit.posted_number, posted_date: hit.posted_date,
    invoice_number: hit.invoice_number, total_amount: Number(hit.total_amount),
    exact_total_match: Boolean(exactTotal), severity, reason,
  });
  if (invoiceNumber) {
    const [rows] = await pool.query(
      `SELECT id, posted_number, posted_date, invoice_number, invoice_amount, total_amount, status
         FROM purchase_invoices
        WHERE supplier_id = ? AND invoice_number = ?
          AND (status IS NULL OR status != 'reversed')
        ORDER BY id DESC LIMIT 5`,
      [supplierId, String(invoiceNumber)]);
    if (rows.length) {
      const exact = total != null
        ? rows.find((r) => Math.abs(Number(r.total_amount) - Number(total)) <= 1 ||
                           Math.abs(Number(r.invoice_amount) - Number(total)) <= 1)
        : null;
      return shape(exact || rows[0], exact ? 'exact' : 'possible',
        exact ? 'same supplier, invoice number and total'
              : 'same supplier and invoice number, total differs',
        exact);
    }
  }
  // No number match: same supplier + same date + same total is still a
  // strong duplicate signal (number may have been OCR-misread).
  if (total != null && date) {
    const [rows] = await pool.query(
      `SELECT id, posted_number, posted_date, invoice_number, invoice_amount, total_amount, status
         FROM purchase_invoices
        WHERE supplier_id = ? AND posted_date = ?
          AND (ABS(total_amount - ?) <= 1 OR ABS(invoice_amount - ?) <= 1)
          AND (status IS NULL OR status != 'reversed')
        ORDER BY id DESC LIMIT 1`,
      [supplierId, String(date).slice(0, 10), Number(total), Number(total)]);
    if (rows.length) {
      return shape(rows[0], 'possible',
        'same supplier, date and total (invoice number differs)', true);
    }
  }
  return null;
}

// Sale-price flag: printed MRP differs from the product's existing pack
// sale price. Flag only — the form always prefills the EXISTING sale
// price, never the OCR MRP (Malik: sale price flagged, never auto-changed).
function salePriceFlag(row, product) {
  if (!product || row.mrp == null || !(Number(row.mrp) > 0)) return null;
  const existing = Number(product.pack_sale_price || 0) ||
    (Number(product.unit_sale_price || 0) * Number(product.pack_size || 1));
  if (!(existing > 0)) return null;
  if (Math.abs(existing - Number(row.mrp)) <= Math.max(1, existing * 0.01)) return null;
  return {
    mrp: Number(row.mrp), existing_pack_sale_price: r2(existing),
    diff_pct: r2(((Number(row.mrp) - existing) / existing) * 100),
  };
}

function purchasePriceChanged(row, product) {
  if (!product || row.tp == null || !(Number(row.tp) > 0)) return null;
  const existing = Number(product.pack_purchase_price || 0);
  if (!(existing > 0)) return null;
  // DB purchase price sometimes equals the GST-inclusive net (Ensure/
  // Ferfer on 73841): compare against TP and net before flagging.
  const candidates = [Number(row.tp), row.net != null && row.qty ? Number(row.net) / row.qty : null]
    .filter((v) => v != null && v > 0);
  if (candidates.some((v) => Math.abs(v - existing) <= Math.max(1, existing * 0.02))) return null;
  return {
    tp: Number(row.tp), existing_pack_purchase_price: r2(existing),
    diff_pct: r2(((Number(row.tp) - existing) / existing) * 100),
  };
}

async function buildReview(parsed, { supplierId = null } = {}) {
  const [suppliers] = await pool.query('SELECT id, name FROM suppliers ORDER BY name');
  let supplier = null;
  if (supplierId) {
    const s = suppliers.find((x) => Number(x.id) === Number(supplierId));
    if (s) supplier = { id: Number(s.id), name: s.name, confidence: 1, picked: true };
  }
  // Remembered supplier template (Phase 3): printed name learned from a
  // confirmed review beats the fuzzy name guess.
  let template = null;
  if (!supplier && parsed.supplier_name) {
    template = await loadTemplateByPrintedName(parsed.supplier_name, parsed.format)
      .catch(() => null);
    if (template) {
      supplier = {
        id: template.supplier_id, name: template.supplier_name,
        confidence: 1, template: true,
      };
    }
  }
  if (!supplier) supplier = matchSupplier(parsed.supplier_name, suppliers);
  const effectiveSupplierId = supplier ? supplier.id : null;
  if (!template && effectiveSupplierId) {
    template = await loadTemplate(effectiveSupplierId, parsed.format).catch(() => null);
  }

  const products = await loadProducts();
  const productIndex = buildProductIndex(products);
  const aliases = await loadAliases(effectiveSupplierId);
  const warnings = [...new Set(parsed.warnings || [])]; // 5-page scan: one continuation warning, not four
  if (!supplier && parsed.supplier_name) {
    warnings.push(`supplier "${parsed.supplier_name}" not matched — pick supplier in review`);
  } else if (supplier && supplier.confidence < 1) {
    warnings.push(`supplier matched as ${supplier.name} (confidence ${supplier.confidence.toFixed(2)}) — confirm in review`);
  }
  if (template && template.remembered) {
    warnings.push(
      `supplier layout remembered for ${supplier ? supplier.name : 'this supplier'} ` +
      `(confirmed ${template.times_confirmed}x)`);
  }

  // Correction learning: stable name fixes apply before matching;
  // money/qty corrections only hint (see learning.js safety rules).
  const corrections = await loadCorrections(effectiveSupplierId).catch(() => []);
  const corrected = learning.applyCorrections(parsed.rows, corrections);

  // Advance-tax rate: remembered template first, else Premier-style
  // 0.5% of net where the invoice carries it; CH-style bills have none.
  const templateAdvRate = template && template.profile
    ? template.profile.advance_tax_rate : null;
  const advRate = templateAdvRate != null ? templateAdvRate
    : (parsed.format === 'premier' || parsed.invoice.advance_tax != null ? 0.005 : null);

  // Match first, then intelligent special-price/bonus pick (needs the
  // matched product's saved price + invoice Adjustment), then build.
  const matched = corrected.rows.map((origRow) => {
    const row = { ...origRow, flags: [...(origRow.flags || [])] };
    const line = { name: row.invoice_name, rate: row.tp, brand: row.brand || undefined, pack: row.pack || undefined };
    const match = matchLine(line, productIndex, aliases, effectiveSupplierId);
    // Review rows preselect the top candidate (status stays 'review' —
    // human confirms or changes it; confirming teaches the alias).
    const preselected = !match.product && match.status === 'review' &&
      match.candidates && match.candidates.length
      ? match.candidates[0].product : null;
    const product = match.product || preselected || null;
    return { row, match, preselected, product };
  });
  // PO-first matching (Malik, 2026-12-25): the shop makes a proper
  // purchase order first, so check open/partial POs of this supplier
  // before review. PO lines improve product picks and flag qty/rate/
  // bonus differences; printed invoice truth always wins. Extra
  // invoice products stay as flagged invoice rows; PO products missing
  // from the invoice are shown short against PO remaining and are
  // NEVER added as invoice rows.
  const scanRowsForPo = matched.map(({ row, match, product }) => ({
    invoice_name: row.invoice_name,
    product_id: product ? Number(product.id) : null,
    product_name: product ? product.name : null,
    candidate_ids: (match.candidates || []).map((c) => Number(c.product.id)),
    candidates: (match.candidates || []).map((c) => ({
      product_id: Number(c.product.id), blockers: c.blockers || [],
    })),
    qty: row.qty ?? null, bonus: row.bonus ?? 0, tp: row.tp ?? null,
    disc_pct: row.disc_pct ?? 0, batch: row.batch ?? null,
    expiry: row.expiry ?? null,
    pack_size: product ? Number(product.pack_size) || 1 : null,
  }));
  const poResult = await poMatch.findPoCandidates({
    supplierId: effectiveSupplierId, rows: scanRowsForPo, invoice: parsed.invoice,
  }).catch(() => ({ candidates: [], best: null, ambiguous: false }));
  const poBest = poResult.best;
  if (poBest && !poResult.ambiguous && poBest.confidence >= 0.6) {
    const lineByRow = new Map(poBest.lines.map((l) => [l.row_index, l]));
    matched.forEach((m, i) => {
      const line = lineByRow.get(i);
      if (!line) return;
      if (m.match.status === 'review' || m.match.status === 'none') {
        const poProduct = products.find((p) => Number(p.id) === line.product_id);
        const identity = poProduct ? scoreCandidate(
          { name: m.row.invoice_name, rate: m.row.tp, pack: m.row.pack || undefined },
          poProduct) : null;
        const identityBlocked = identity && identity.blockers.some((b) =>
          /strength .* !=|form differs|variant differs/.test(b));
        if (poProduct && !identityBlocked &&
            (!m.product || Number(m.product.id) !== line.product_id)) {
          m.product = poProduct;
          m.preselected = true;
          m.match = { ...m.match, status: 'po', confidence: poBest.confidence };
          m.row.flags.push(
            `matched from Purchase Order ${poBest.number} — check product`);
        } else if (poProduct && !identityBlocked && m.match.status === 'review') {
          m.match = { ...m.match, status: 'po', confidence: poBest.confidence };
          m.row.flags.push(
            `confirmed by Purchase Order ${poBest.number} — check product`);
        }
      }
    });
    warnings.push(
      `Purchase Order ${poBest.number} matches this invoice ` +
      `(${Math.round(poBest.confidence * 100)}%, ${poBest.matched_rows}/${poBest.invoice_rows} rows) — ` +
      'receive against it or import without PO below');
    if (poBest.extra.length) {
      warnings.push(
        `${poBest.extra.length} invoice product(s) not on PO ${poBest.number} — ` +
        'kept as invoice rows for review, PO remaining unchanged for them');
    }
    if (poBest.not_on_invoice.length) {
      warnings.push(
        `${poBest.not_on_invoice.length} PO product(s) missing from this invoice — ` +
        'not added to invoice rows; they stay short on the PO');
    }
  } else if (poResult.ambiguous) {
    warnings.push(
      'more than one open Purchase Order matches this invoice — pick the right one below');
  }

  // Total intelligence: the printed invoice total/Adjustment/gross
  // decide which candidate prices are correct (Malik 2026-12-24) —
  // the combination that makes the rows add up to the printed total
  // wins, saved price only breaks ties.
  const specialResult = applySpecialPrices(
    matched.map(({ row, product }) => ({ row, product })), {
      adjustment: parsed.invoice.adjustment ?? null,
      invoiceTotal: parsed.invoice.total ?? null,
      printedAmount: parsed.totals.printed ? parsed.totals.printed.amount : null,
      printedNet: parsed.totals.printed ? parsed.totals.printed.net : null,
      advanceTax: parsed.invoice.advance_tax ?? null,
      advInNet: parsed.invoice.adv_in_net,
      billDiscount: parsed.invoice.bill_discount ?? null,
    });
  if (specialResult.totalMatched && specialResult.partial) {
    warnings.push(
      `special prices picked as the closest match to ${specialResult.evidence} — ` +
      'remaining difference still to check, totals do not fully agree');
  } else if (specialResult.totalMatched) {
    warnings.push(
      `special prices picked so the rows match ${specialResult.evidence} — ` +
      'totals now agree, no manual discount needed');
  } else if (parsed.invoice.adjustment > 0 && specialResult.appliedSaving > 0 &&
      Math.abs(specialResult.appliedSaving - parsed.invoice.adjustment) <=
        Math.max(1, parsed.invoice.adjustment * 0.005)) {
    warnings.push(
      `special prices match printed Adjustment ${parsed.invoice.adjustment} — ` +
      'totals now agree, no manual discount needed');
  }
  if (specialResult.ambiguous) {
    warnings.push(
      'more than one special-price combination matches the printed ' +
      'invoice total — none picked, check the flagged rows');
  }
  // Row PO links only when the best PO is accepted (same gate as
  // status/warning); a weak candidate stays in po_candidates for a
  // manual pick and must not silently link rows for receiving.
  const poAccepted = Boolean(poBest && !poResult.ambiguous &&
    poBest.confidence >= 0.6);
  const poLineByRow = new Map(
    (poAccepted ? poBest.lines : []).map((l) => [l.row_index, l]));
  const poExtraRows = new Set(
    (poAccepted ? poBest.extra : []).map((e) => e.row_index));
  const rows = matched.map(({ row, match, preselected, product }, rowIndex) => {
    const adv = row.adv != null ? r2(Number(row.adv))
      : (row.net != null && advRate != null ? r2(Number(row.net) * advRate) : null);
    return {
      invoice_name: row.invoice_name,
      product_id: product ? Number(product.id) : null,
      product_name: product ? product.name : null,
      status: match.status, // alias | auto | review | none
      preselected: Boolean(preselected),
      confidence: Math.round((match.confidence || 0) * 1000) / 1000,
      candidates: (match.candidates || []).map((c) => ({
        product_id: Number(c.product.id), product_name: c.product.name,
        brand: c.product.brand || null, pack_size: c.product.pack_size,
        score: Math.round(c.score * 1000) / 1000,
        reasons: c.reasons, blockers: c.blockers,
      })),
      mrp: row.mrp ?? null, tp: row.tp ?? null,
      printed_tp: row.printed_tp ?? null,
      special_prices: row.special_prices || [],
      smart_prices: row.smart_prices || [],
      qty: row.qty ?? null, bonus: row.bonus ?? 0,
      batch: row.batch ?? null, expiry: row.expiry ?? null,
      amount: row.amount ?? null, disc_pct: row.disc_pct ?? 0,
      disc_amt: row.disc_amt ?? null,
      gst: row.gst ?? null, further: row.further ?? null, add_gst: row.add_gst ?? null, wht: row.wht ?? null, net: row.net ?? null,
      adv,
      pack_size: product ? Number(product.pack_size) || 1 : null,
      po: poLineByRow.get(rowIndex) ? {
        purchase_order_id: poBest.purchase_order_id,
        purchase_order_item_id: poLineByRow.get(rowIndex).purchase_order_item_id,
        number: poBest.number,
        ordered_packs: poLineByRow.get(rowIndex).ordered_packs,
        remaining_packs: poLineByRow.get(rowIndex).remaining_packs,
        qty_diff_packs: poLineByRow.get(rowIndex).qty_diff_packs,
        po_tp: poLineByRow.get(rowIndex).po_tp,
        rate_diff_pct: poLineByRow.get(rowIndex).rate_diff_pct,
      } : null,
      po_extra: poExtraRows.has(rowIndex),
      flags: [
        ...(row.flags || []),
        ...(poLineByRow.get(rowIndex) ? poLineByRow.get(rowIndex).flags : []),
        ...(poExtraRows.has(rowIndex)
          ? [`not on Purchase Order ${poBest.number} — extra product, check before receiving`]
          : []),
      ],
      sale_price_flag: salePriceFlag(row, product),
      purchase_price_changed: purchasePriceChanged(row, product),
    };
  });

  const duplicate = await findDuplicate(
    effectiveSupplierId, parsed.invoice.number, parsed.invoice.total, parsed.invoice.date);
  if (duplicate) {
    warnings.push(`${duplicate.severity === 'exact' ? 'duplicate' : 'possible duplicate'}: ` +
      `already saved as ${duplicate.posted_number} (${duplicate.posted_date}, ` +
      `total ${duplicate.total_amount}) — ${duplicate.reason}`);
  }

  return {
    supplier,
    supplier_name_printed: parsed.supplier_name || null,
    invoice: parsed.invoice,
    duplicate,
    template: template ? {
      remembered: template.remembered,
      times_confirmed: template.times_confirmed,
      format: template.format,
      profile: template.profile,
    } : null,
    learning: {
      corrections_applied: corrected.applied,
      correction_hints: corrected.hints,
    },
    rows,
    po_candidates: poResult.candidates,
    po_best_id: poAccepted ? poBest.purchase_order_id : null,
    po_ambiguous: poResult.ambiguous,
    totals: {
      // Special prices applied: row sums are the truth now (Hafiz
      // gross 8726.36 -> 4406.36, agreeing with printed 4,406).
      amount: specialResult.appliedSaving > 0
        ? r2(rows.reduce((s, r) => s + (Number(r.amount) || 0), 0))
        : parsed.totals.amount,
      gst: parsed.totals.gst,
      further: parsed.totals.further || 0,
      add_gst: parsed.totals.add_gst,
      net: specialResult.appliedSaving > 0
        ? r2(rows.reduce((s, r) => s + (Number(r.net) || 0), 0))
        : parsed.totals.net,
      // Per-product discount total (ECP 7.85) stays on its row;
      // bill_discount is only a true invoice-level discount.
      discount: r2(rows.reduce((s, row) => s + (Number(row.disc_amt) || 0), 0)),
      bill_discount: parsed.invoice.bill_discount ?? null,
      adjustment: parsed.invoice.adjustment ?? null,
      special_saving: specialResult.appliedSaving,
      special_total_matched: specialResult.totalMatched,
      adv_in_net: Boolean(parsed.invoice.adv_in_net),
      adv: r2(rows.reduce((s, r) => s + (r.adv || 0), 0)),
      wht: r2(rows.reduce((s, r) => s + (Number(r.wht) || 0), 0)),
      rounding: parsed.invoice.rounding ?? null,
      printed: parsed.totals.printed || {},
    },
    warnings,
  };
}

// OCR expiry "M-YY" -> form expiry. Two-digit year becomes YYYY-MM-01;
// a clipped one-digit year stays raw so the human fixes it in the form.
function formExpiry(expiry) {
  if (!expiry) return '';
  const m = String(expiry).match(/^(\d{1,2})-(\d{2})$/);
  if (m) return `20${m[2]}-${String(m[1]).padStart(2, '0')}-01`;
  return String(expiry);
}

/**
 * Build purchase-form initialData from reviewed rows (human-confirmed
 * product picks). Qty/bonus on a supplier invoice are PACKS.
 * Sale/wholesale prices always come from the existing product, never
 * OCR MRP. Tax fields use PurchaseInvoiceFormTax item names
 * (gst_rate/gst_amount/.../adv_tax_rate/adv_tax_amount, gst_claimable);
 * the legacy OFF form ignores them and uses footer advance_tax_amount.
 */
async function buildPrefill({ supplier_id, invoice = {}, rows = [], purchase_order_id = null }) {
  const [supRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [supplier_id]);
  if (!supRows.length) { const e = new Error('Supplier not found'); e.status = 422; throw e; }
  const supplier = supRows[0];
  // Receive against a PO chosen in scan review: validate it is open
  // and link matched items to PO lines. The supplier picked in
  // review may differ from the PO supplier (Malik: everything in
  // the converted draft is changeable) — the PO keeps its supplier,
  // the draft carries the picked one, and saving audits the change.
  // Extra invoice products stay unlinked rows (existing PO-receive
  // rule); PO products missing from the invoice are not added.
  let po = null;
  const poLineByProduct = new Map();
  if (purchase_order_id) {
    const [poRows] = await pool.query(
      'SELECT * FROM purchase_orders WHERE id = ? LIMIT 1', [Number(purchase_order_id)]);
    if (!poRows.length) { const e = new Error('Purchase Order not found'); e.status = 422; throw e; }
    po = poRows[0];
    if (!['ordered', 'partially_received'].includes(po.status)) {
      const e = new Error('This Purchase Order cannot be received.'); e.status = 422; throw e;
    }
    const [poItems] = await pool.query(
      'SELECT * FROM purchase_order_items WHERE purchase_order_id = ? ORDER BY id', [po.id]);
    for (const it of poItems) {
      if (!poLineByProduct.has(Number(it.product_id))) {
        poLineByProduct.set(Number(it.product_id), it);
      }
    }
  }
  const productIds = [...new Set(rows.map((r) => Number(r.product_id)).filter((id) => id > 0))];
  const products = new Map();
  if (productIds.length) {
    const [prows] = await pool.query(
      `SELECT p.*, br.name AS brand_name FROM products p
         LEFT JOIN brands br ON br.id = p.brand_id
        WHERE p.id IN (${productIds.map(() => '?').join(',')})`, productIds);
    for (const p of prows) products.set(Number(p.id), p);
  }
  const items = [];
  const skipped = [];
  let advTotal = 0;
  for (const row of rows) {
    const p = products.get(Number(row.product_id));
    if (!p) { skipped.push({ invoice_name: row.invoice_name || null, reason: 'no product picked' }); continue; }
    const packSize = Math.max(1, Number(p.pack_size) || 1);
    const packQty = Number(row.qty) || 0;
    const packBonus = Number(row.bonus) || 0;
    const packPurchase = row.tp != null ? Number(row.tp) : Number(p.pack_purchase_price || 0);
    const amount = row.amount != null ? Number(row.amount) : r2(packQty * packPurchase);
    const gstAmount = Number(row.gst) || 0;
    const addGstAmount = (Number(row.further) || 0) + (Number(row.add_gst) || 0);
    // Premier Add GST is further tax on the same base for form purposes:
    // GST column = gst, Further column = add_gst. Rates are derived at
    // FULL precision on the form's exact goods base (qty x TP, not the
    // supplier's rounded Amount column) so the form's rate x base
    // reproduces the printed tax amount to the paisa — same contract as
    // amount-edited tax cells. Rounding the rate here drifted GST/Adv
    // totals (Premier: Adv 55.40 shown vs 57.42 printed).
    // Printed row discount amount is truth: derive Disc% at full
    // precision from it so the form row net reproduces the invoice
    // (ECP qty10 x 26.17 - 7.85 + adv1.27 = 255.12), never as a
    // bottom bill discount.
    const rowDiscAmt = Number(row.disc_amt) || 0;
    const grossGoods = packQty * packPurchase;
    const rowDiscPct = rowDiscAmt > 0 && grossGoods > 0
      ? (rowDiscAmt / grossGoods) * 100
      : (Number(row.disc_pct) || 0);
    const goodsBase = grossGoods * (1 - rowDiscPct / 100);
    const rateOf = (amt) => (goodsBase > 0 && amt > 0 ? (amt / goodsBase) * 100 : 0);
    const net = row.net != null ? Number(row.net) : r2(amount + gstAmount + addGstAmount);
    const advAmount = row.adv != null ? Number(row.adv) : 0;
    const whtAmount = row.wht != null ? Number(row.wht) : 0;
    advTotal += advAmount;
    const unitSale = Number(p.unit_sale_price || 0);
    const wholeUnit = Number(p.whole_sale_unit_price || 0);
    items.push({
      product_id: Number(p.id),
      purchase_order_item_id: po && poLineByProduct.has(Number(p.id))
        ? Number(poLineByProduct.get(Number(p.id)).id) : null,
      brand_id: p.brand_id || null,
      brand_name: p.brand_name || null,
      pack_size: packSize,
      pack_quantity: packQty,
      unit_quantity: packQty * packSize,
      pack_bonus: packBonus,
      unit_bonus: packBonus * packSize,
      pack_purchase_price: packPurchase,
      unit_purchase_price: packPurchase / packSize, // full precision: form goods = unit qty x unit price; r2 here drifted totals (Sameel +0.39)
      // Existing product sale price — NEVER the OCR MRP.
      pack_sale_price: Number(p.pack_sale_price || 0) || r2(unitSale * packSize),
      unit_sale_price: unitSale,
      whole_sale_pack_price: Number(p.whole_sale_pack_price || 0) || r2(wholeUnit * packSize),
      whole_sale_unit_price: wholeUnit,
      item_discount_percentage: rowDiscPct,
      item_discount_amount: rowDiscAmt,
      batch: row.batch || '',
      expiry: formExpiry(row.expiry),
      gst_rate: rateOf(gstAmount), gst_amount: gstAmount, gst_claimable: 0,
      further_rate: rateOf(addGstAmount), further_amount: addGstAmount,
      // 236H is 0.5% of NET (goods+GST+further) on the supplier bill,
      // but the form tax base is goods only — derive the equivalent
      // full-precision rate so the printed Adv amount stays exact.
      // (Bottom Adv % all still shows the invoice 0.5 baseline; rows
      // whose GST makes net != goods are marked exceptions.)
      adv_tax_rate: rateOf(advAmount),
      adv_tax_amount: advAmount,
      fed_rate: 0, fed_amount: 0,
      wht_rate: rateOf(whtAmount), wht_amount: whtAmount,
      product: { ...p, brand: p.brand_id ? { id: p.brand_id, name: p.brand_name || null } : null },
    });
  }
  return {
    purchase_order_id: po ? Number(po.id) : null,
    purchase_order: po ? { id: Number(po.id), number: po.number || `PO-${po.id}` } : null,
    purchase_order_supplier_id: po ? Number(po.supplier_id) : null,
    supplier_changed_from_po: Boolean(po
      && Number(po.supplier_id) !== Number(supplier.id)),
    receipt_key: po ? crypto.randomUUID() : null,
    supplier_id: Number(supplier.id),
    supplier,
    invoice_number: invoice.number || '',
    invoice_amount: invoice.total != null ? Number(invoice.total) : '',
    posted_date: invoice.date || new Date().toISOString().slice(0, 10),
    // Bottom discount only for a true bill-level discount; row
    // discounts (disc_amt) already sit on their product rows above.
    discount_amount: Number(invoice.bill_discount) > 0
      ? Number(invoice.bill_discount) : '',
    discount_percentage: '',
    advance_tax_amount: r2(advTotal),
    advance_tax_rate: 0.5,
    items,
    skipped,
  };
}

module.exports = {
  SEED_ALIASES, ensureOcrSchema, loadAliases, saveAlias, loadProducts,
  matchSupplier, findDuplicate, salePriceFlag, purchasePriceChanged,
  applySpecialPrices, savedPackPrices,
  buildReview, buildPrefill, formExpiry,
  loadTemplate, loadTemplateByPrintedName, saveTemplate,
  loadCorrections, saveCorrections, learnFromReview,
};

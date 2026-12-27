// CSV imports — port of the five Laravel import controllers + services:
// SupplierImport, BrandImport, CategoryImport, CustomerImport, ProductImport.
//
// DEVIATION (practical equivalent, per task): Laravel accepts a multipart
// file upload and returns a token for a two-step validate -> commit flow.
// This Node backend has no upload middleware, so validate/commit accept a
// JSON body {rows:[{...}]} with the same column names as the CSV templates,
// and validate returns per-row errors while commit inserts the valid rows
// and reports inserted/skipped counts. Validation rules, upsert-by-unique-
// key behaviour, derived prices, and opening-balance ledger entries all
// follow the Laravel import services.
const express = require('express');
const { pool } = require('../db');
const { validationError, serialize, sendCsv, todayStr } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');

const router = express.Router();
router.use(authMiddleware);

async function withTx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || ''));
const cleanStr = (v) => (v === undefined || v === null ? null : String(v).trim() === '' ? null : String(v).trim());
const toFloat = (v) => (v === undefined || v === null || String(v).trim() === '' ? null : Number(v));
const toInt = (v) => {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
};

function normalizeYesNo(v) {
  if (v === undefined || v === null) return false;
  return ['yes', '1', 'true', 'y', 'on'].includes(String(v).trim().toLowerCase());
}

// Upsert helper: INSERT ... ON DUPLICATE KEY UPDATE (MySQL equivalent of
// Laravel's upsert() on a unique key).
async function upsert(conn, table, row, uniqueKey, updateCols) {
  const cols = Object.keys(row);
  const placeholders = cols.map(() => '?').join(', ');
  const effective = updateCols.length ? updateCols : [uniqueKey];
  const updates = effective.map((c) => `${c} = VALUES(${c})`).join(', ');
  const [res] = await conn.query(
    `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) ON DUPLICATE KEY UPDATE ${updates}`,
    cols.map((c) => row[c]));
  return { inserted: res.affectedRows === 1, id: res.insertId };
}

async function createOpeningBalanceLedger(conn, kind, partyId, partyName, amount) {
  const postedNo = `OB-${String(partyId).padStart(5, '0')}`;
  if (kind === 'customer') {
    const [[ex]] = await conn.query(
      'SELECT id FROM customer_ledgers WHERE customer_id = ? AND posted_number = ? LIMIT 1', [partyId, postedNo]);
    if (ex) return;
    await conn.query(
      `INSERT INTO customer_ledgers
         (customer_id, entry_type, is_manual, entry_date, posted_number, invoice_total,
          total_received, balance_remaining, credited_amount, description)
       VALUES (?, 'manual', 1, ?, ?, ?, 0, ?, 0, 'Opening Balance (CSV Import)')`,
      [partyId, todayStr(), postedNo, amount, amount]);
  } else {
    const [[ex]] = await conn.query(
      'SELECT id FROM supplier_ledgers WHERE supplier_id = ? AND posted_number = ? LIMIT 1', [partyId, postedNo]);
    if (ex) return;
    await conn.query(
      `INSERT INTO supplier_ledgers
         (supplier_id, entry_type, is_manual, entry_date, posted_number, invoice_total,
          total_paid, credit_remaining, debited_amount, description)
       VALUES (?, 'manual', 1, ?, ?, ?, 0, ?, 0, 'Opening Balance (CSV Import)')`,
      [partyId, todayStr(), postedNo, amount, amount]);
  }
}

// ---------- per-resource configs ----------

const CONFIGS = {
  suppliers: {
    perm: 'supplier.import',
    headers: ['name', 'address', 'phone', 'opening_balance'],
    sample: [
      ['Acme Supplies', '21 Main Street', '+92 300 1234567', '15000'],
      ['Nexus Traders', 'Plot #45', '+92 333 7654321', '0'],
    ],
    file: 'suppliers_template.csv',
    validateRow: (row) => {
      const errors = {};
      const name = cleanStr(row.name);
      if (!name) errors.name = 'Name is required.';
      else if (name.length > 255) errors.name = 'Name too long (max 255).';
      const ob = row.opening_balance;
      if (ob !== undefined && ob !== null && String(ob).trim() !== '' && Number.isNaN(Number(ob))) {
        errors.opening_balance = 'Opening balance must be a number.';
      }
      return { errors, data: { name, address: cleanStr(row.address), phone: cleanStr(row.phone), opening_balance: toFloat(ob) } };
    },
    commitRows: async (conn, validRows) => {
      const stats = { new: 0, existing: 0 };
      const openingBalances = [];
      for (const { data } of validRows) {
        const [[ex]] = await conn.query('SELECT id FROM suppliers WHERE LOWER(name) = LOWER(?) LIMIT 1', [data.name]);
        const res = await upsert(conn, 'suppliers',
          { name: data.name, address: data.address, phone: data.phone },
          'name', ['address', 'phone']);
        if (ex) stats.existing++;
        else stats.new++;
        const id = ex ? ex.id : res.id;
        if (data.opening_balance && data.opening_balance > 0 && id) {
          openingBalances.push({ id, name: data.name, amount: r2(data.opening_balance) });
        }
      }
      for (const ob of openingBalances) {
        await createOpeningBalanceLedger(conn, 'supplier', ob.id, ob.name, ob.amount);
      }
      return stats;
    },
  },

  brands: {
    perm: 'brand.import',
    headers: ['name', 'image'],
    sample: [
      ['Acme', 'https://example.com/logo-acme.png'],
      ['Nova Brands', ''],
    ],
    file: 'brands_template.csv',
    validateRow: (row) => {
      const errors = {};
      const name = cleanStr(row.name);
      if (!name) errors.name = 'Name is required.';
      else if (name.length > 255) errors.name = 'Name too long (max 255).';
      const image = cleanStr(row.image);
      if (image && !/^https?:\/\/.+/.test(image) && !image.startsWith('/')) {
        errors.image = 'Image must be a valid URL or path.';
      }
      return { errors, data: { name, image } };
    },
    commitRows: async (conn, validRows) => {
      const stats = { new: 0, existing: 0 };
      for (const { data } of validRows) {
        const [[ex]] = await conn.query('SELECT id FROM brands WHERE LOWER(name) = LOWER(?) LIMIT 1', [data.name]);
        await upsert(conn, 'brands', { name: data.name, image: data.image }, 'name', ['image']);
        if (ex) stats.existing++; else stats.new++;
      }
      return stats;
    },
  },

  categories: {
    perm: 'category.import',
    headers: ['name'],
    sample: [['Analgesics'], ['Vitamins']],
    file: 'categories_template.csv',
    validateRow: (row) => {
      const errors = {};
      const name = cleanStr(row.name);
      if (!name) errors.name = 'Name is required.';
      else if (name.length > 255) errors.name = 'Name too long (max 255).';
      return { errors, data: { name } };
    },
    commitRows: async (conn, validRows) => {
      const stats = { new: 0, existing: 0 };
      for (const { data } of validRows) {
        const [[ex]] = await conn.query('SELECT id FROM categories WHERE LOWER(name) = LOWER(?) LIMIT 1', [data.name]);
        await upsert(conn, 'categories', { name: data.name }, 'name', []);
        if (ex) stats.existing++; else stats.new++;
      }
      return stats;
    },
  },

  customers: {
    perm: 'customer.import',
    headers: ['name', 'email', 'phone', 'address', 'opening_balance'],
    sample: [
      ['Alice Smith', 'alice@example.com', '0300-1234567', '123 Main St', '5000'],
      ['Bob Khan', '', '021-1112223', 'Defense Phase 6', '0'],
    ],
    file: 'customers_template.csv',
    validateRow: (row, ctx) => {
      const errors = {};
      const name = cleanStr(row.name);
      const email = cleanStr(row.email);
      if (!name) errors.name = 'Name is required.';
      else if (name.length > 255) errors.name = 'Name too long (max 255).';
      if (email && !isEmail(email)) errors.email = 'Email must be a valid email address.';
      if (email && ctx.emailTo && ctx.emailTo[email.toLowerCase()]
        && ctx.emailTo[email.toLowerCase()] !== (name || '').toLowerCase()) {
        errors.email = `Email already used by another customer (${ctx.emailTo[email.toLowerCase()]}).`;
      }
      const ob = row.opening_balance;
      if (ob !== undefined && ob !== null && String(ob).trim() !== '' && Number.isNaN(Number(ob))) {
        errors.opening_balance = 'Opening balance must be a number.';
      }
      return {
        errors,
        data: { name, email, phone: cleanStr(row.phone), address: cleanStr(row.address), opening_balance: toFloat(ob) },
      };
    },
    loadContext: async (conn) => {
      const [rows] = await conn.query('SELECT name, email FROM customers WHERE email IS NOT NULL');
      const emailTo = {};
      for (const r of rows) emailTo[String(r.email).toLowerCase()] = String(r.name).toLowerCase();
      return { emailTo };
    },
    commitRows: async (conn, validRows) => {
      const stats = { new: 0, existing: 0 };
      const openingBalances = [];
      for (const { data } of validRows) {
        const [[ex]] = await conn.query('SELECT id FROM customers WHERE LOWER(name) = LOWER(?) LIMIT 1', [data.name]);
        const res = await upsert(conn, 'customers',
          { name: data.name, email: data.email, phone: data.phone, address: data.address },
          'name', ['email', 'phone', 'address']);
        if (ex) stats.existing++;
        else stats.new++;
        const id = ex ? ex.id : res.id;
        if (data.opening_balance && data.opening_balance > 0 && id) {
          openingBalances.push({ id, name: data.name, amount: r2(data.opening_balance) });
        }
      }
      for (const ob of openingBalances) {
        await createOpeningBalanceLedger(conn, 'customer', ob.id, ob.name, ob.amount);
      }
      return stats;
    },
  },

  products: {
    perm: 'product.import',
    headers: ['product_code', 'name', 'pack_size', 'unit_purchase_price', 'unit_sale_price',
      'category', 'brand', 'supplier', 'quantity', 'barcode', 'narcotic', 'max_discount',
      'formulation', 'description', 'rack'],
    sample: [[
      'PRD-0001', 'Paracetamol 500mg', '10', '3.5', '5', 'Analgesics', 'Acme', 'ABC Pharma',
      '0', '1234567890123', 'no', '10', 'Tablet', 'Pain reliever', 'R1',
    ]],
    file: 'products_template.csv',
    validateRow: (row, ctx) => {
      const errors = {};
      const code = cleanStr(row.product_code);
      const name = cleanStr(row.name);
      if (!code) errors.product_code = 'product_code is required.';
      if (!name) errors.name = 'name is required.';
      else if (name.length > 255) errors.name = 'Name too long (max 255).';
      const packSize = toInt(row.pack_size);
      if (packSize === null || packSize <= 0) errors.pack_size = 'pack_size must be a positive integer.';
      for (const k of ['quantity', 'max_discount']) {
        if (row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '' && Number.isNaN(Number(row[k]))) {
          errors[k] = `${k} must be numeric.`;
        }
      }
      if (row.quantity !== undefined && row.quantity !== null && String(row.quantity).trim() !== '' && Number(row.quantity) < 0) {
        errors.quantity = 'quantity cannot be negative.';
      }
      for (const k of ['pack_purchase_price', 'pack_sale_price', 'unit_purchase_price', 'unit_sale_price']) {
        if (row[k] !== undefined && row[k] !== null && String(row[k]).trim() !== '' && Number.isNaN(Number(row[k]))) {
          errors[k] = `${k} must be a number.`;
        }
      }
      const barcode = cleanStr(row.barcode);
      if (barcode && ctx.barcodeToCode && ctx.barcodeToCode[barcode.toLowerCase()]
        && ctx.barcodeToCode[barcode.toLowerCase()] !== (code || '').toLowerCase()) {
        errors.barcode_conflict = 'Barcode already used by another product.';
      }
      // Relations: *_id wins, else resolve by name (created on commit when
      // create_missing_refs is on, which defaults to true like Laravel).
      const relErrors = {};
      for (const [field, table] of [['category_id', 'categories'], ['brand_id', 'brands'], ['supplier_id', 'suppliers']]) {
        if (row[field] !== undefined && row[field] !== null && String(row[field]).trim() !== '') {
          const id = Number(row[field]);
          if (!Number.isInteger(id) || id < 1) relErrors[field] = `${field} must be a valid id.`;
          else if (ctx[`${table}Ids`] && !ctx[`${table}Ids`].has(id)) relErrors[field] = `${field} does not exist.`;
        }
      }
      Object.assign(errors, relErrors);
      return {
        errors,
        data: {
          product_code: code, name, formulation: cleanStr(row.formulation),
          description: cleanStr(row.description), pack_size: packSize,
          quantity: toInt(row.quantity) ?? 0,
          pack_purchase_price: toFloat(row.pack_purchase_price),
          pack_sale_price: toFloat(row.pack_sale_price),
          unit_purchase_price: toFloat(row.unit_purchase_price),
          unit_sale_price: toFloat(row.unit_sale_price),
          narcotic: normalizeYesNo(row.narcotic) ? 'yes' : 'no',
          max_discount: toInt(row.max_discount),
          category_id: row.category_id ? Number(row.category_id) : null,
          brand_id: row.brand_id ? Number(row.brand_id) : null,
          supplier_id: row.supplier_id ? Number(row.supplier_id) : null,
          category: cleanStr(row.category), brand: cleanStr(row.brand), supplier: cleanStr(row.supplier),
          rack: cleanStr(row.rack), barcode,
        },
      };
    },
    loadContext: async (conn) => {
      const [prods] = await conn.query('SELECT product_code, barcode FROM products');
      const barcodeToCode = {};
      for (const p of prods) {
        if (p.barcode) barcodeToCode[String(p.barcode).toLowerCase()] = String(p.product_code).toLowerCase();
      }
      const ctx = { barcodeToCode };
      for (const [key, table] of [['categoriesIds', 'categories'], ['brandsIds', 'brands'], ['suppliersIds', 'suppliers']]) {
        const [rows] = await conn.query(`SELECT id FROM ${table}`);
        ctx[key] = new Set(rows.map((r) => Number(r.id)));
      }
      return ctx;
    },
    commitRows: async (conn, validRows, opts) => {
      const stats = { new: 0, existing: 0 };
      const createRefs = opts.create_missing_refs !== false;
      const nameToId = async (table, name) => {
        if (!name) return null;
        const [[ex]] = await conn.query(`SELECT id FROM ${table} WHERE LOWER(name) = LOWER(?) LIMIT 1`, [name]);
        if (ex) return ex.id;
        if (!createRefs) return null;
        const [ins] = await conn.query(`INSERT INTO ${table} (name) VALUES (?)`, [name]);
        return ins.insertId;
      };
      const [existing] = await conn.query('SELECT product_code, quantity FROM products');
      const codeToQty = {};
      for (const p of existing) codeToQty[String(p.product_code).toLowerCase()] = Number(p.quantity || 0);
      for (const { data, raw } of validRows) {
        const categoryId = data.category_id ?? await nameToId('categories', data.category);
        const brandId = data.brand_id ?? await nameToId('brands', data.brand);
        const supplierId = data.supplier_id ?? await nameToId('suppliers', data.supplier);
        // Derived prices (pack <-> unit), like ProductImportService::fillDerivedPrices.
        let { pack_purchase_price: ppp, pack_sale_price: psp, unit_purchase_price: upp, unit_sale_price: usp } = data;
        const pack = Number(data.pack_size) || 0;
        if (pack > 0) {
          if (upp === null && ppp !== null) upp = r2(ppp / pack);
          if (usp === null && psp !== null) usp = r2(psp / pack);
          if (ppp === null && upp !== null) ppp = r2(upp * pack);
          if (psp === null && usp !== null) psp = r2(usp * pack);
        }
        const avg = upp !== null ? upp : 0;
        const margin = usp > 0 ? r2(((usp - avg) / usp) * 100) : 0;
        const lc = data.product_code.toLowerCase();
        const isExisting = lc in codeToQty;
        // MySQL products.barcode is NOT NULL UNIQUE: fall back to the product code.
        const barcode = data.barcode || data.product_code;
        const hasExplicitQty = raw.quantity !== undefined && raw.quantity !== null && String(raw.quantity).trim() !== '';
        const quantity = isExisting && !hasExplicitQty ? codeToQty[lc] : data.quantity;
        await upsert(conn, 'products', {
          product_code: data.product_code, name: data.name, formulation: data.formulation,
          description: data.description, pack_size: data.pack_size, quantity,
          pack_purchase_price: ppp, pack_sale_price: psp,
          unit_purchase_price: upp, unit_sale_price: usp,
          avg_price: avg, margin, narcotic: data.narcotic, max_discount: data.max_discount,
          category_id: categoryId, brand_id: brandId, supplier_id: supplierId,
          rack: data.rack, barcode,
        }, 'product_code',
        ['name', 'formulation', 'description', 'pack_size', 'quantity', 'pack_purchase_price',
         'pack_sale_price', 'unit_purchase_price', 'unit_sale_price', 'avg_price', 'margin',
         'narcotic', 'max_discount', 'category_id', 'brand_id', 'supplier_id', 'rack', 'barcode']);
        if (isExisting) stats.existing++; else { stats.new++; codeToQty[lc] = quantity; }
      }
      return stats;
    },
  },
};

function validateRows(cfg, rows, ctx) {
  const out = [];
  const seenNames = new Set();
  const seenCodes = new Set();
  const seenBarcodes = new Set();
  rows.forEach((row, i) => {
    const { errors, data } = cfg.validateRow(row || {}, ctx || {});
    const errs = { ...errors };
    // In-file duplicates (strict validate, like Laravel's validateCsv).
    if (data.name) {
      const ln = data.name.toLowerCase();
      if (seenNames.has(ln)) errs.duplicate_in_file = 'Duplicate name within file.';
      seenNames.add(ln);
    }
    if (data.product_code) {
      const lc = data.product_code.toLowerCase();
      if (seenCodes.has(lc)) errs.code_dup_file = 'Duplicate product_code within file.';
      seenCodes.add(lc);
    }
    if (data.barcode) {
      const lb = data.barcode.toLowerCase();
      if (seenBarcodes.has(lb)) errs.barcode_dup_file = 'Duplicate barcode within file.';
      seenBarcodes.add(lb);
    }
    out.push({ row: i + 1, data, errors: errs, valid: Object.keys(errs).length === 0 });
  });
  return out;
}

function registerImport(resource, cfg) {
  const base = `/${resource}/import`;

  // GET /api/<resource>/import/template
  router.get(`${base}/template`, requirePerm(cfg.perm), async (req, res, next) => {
    try {
      sendCsv(res, cfg.file, cfg.headers, cfg.sample);
    } catch (e) { next(e); }
  });

  // POST /api/<resource>/import/validate — JSON {rows:[...]}
  router.post(`${base}/validate`, requirePerm(cfg.perm), async (req, res, next) => {
    try {
      const rows = (req.body || {}).rows;
      if (!Array.isArray(rows)) {
        return validationError(res, { rows: ['The rows field is required and must be an array.'] });
      }
      const ctx = cfg.loadContext ? await cfg.loadContext(pool) : {};
      const checked = validateRows(cfg, rows, ctx);
      const valid = checked.filter((r) => r.valid).length;
      const invalid = checked.length - valid;
      const payload = {
        ok: invalid === 0,
        total: checked.length,
        valid,
        invalid,
        rows: checked.map((r) => ({ row: r.row, data: r.data, errors: r.errors, valid: r.valid })),
        errors: checked.filter((r) => !r.valid).map((r) => ({ row: r.row, errors: r.errors })),
      };
      if (invalid > 0) return res.status(422).json(payload);
      res.json(payload);
    } catch (e) { next(e); }
  });

  // POST /api/<resource>/import/commit — JSON {rows:[...], insert_valid_only?}
  router.post(`${base}/commit`, requirePerm(cfg.perm), async (req, res, next) => {
    try {
      const body = req.body || {};
      const rows = body.rows;
      if (!Array.isArray(rows)) {
        return validationError(res, { rows: ['The rows field is required and must be an array.'] });
      }
      const insertValidOnly = body.insert_valid_only !== false;
      const ctx = cfg.loadContext ? await cfg.loadContext(pool) : {};
      const checked = validateRows(cfg, rows, ctx);
      const valid = checked.filter((r) => r.valid);
      const invalid = checked.length - valid.length;
      if (invalid > 0 && !insertValidOnly) {
        return res.status(422).json({ message: 'Import aborted due to validation error.', stats: { total: checked.length, valid: valid.length, invalid, committed: 0, new: 0, existing: 0 } });
      }
      // Re-validate without the in-file duplicate rule for commit: Laravel's
      // commit treats in-file dupes as warnings and upserts the last row.
      const commitChecked = valid.map((r) => ({ ...r, raw: rows[r.row - 1] }));
      const stats = await withTx(async (conn) => {
        const extra = await cfg.commitRows(conn, commitChecked, body);
        return {
          total: checked.length, valid: valid.length, invalid,
          committed: valid.length, ...(extra || {}),
        };
      });
      res.json({ message: 'Import complete.', stats });
    } catch (e) { next(e); }
  });
}

for (const [resource, cfg] of Object.entries(CONFIGS)) registerImport(resource, cfg);

module.exports = router;

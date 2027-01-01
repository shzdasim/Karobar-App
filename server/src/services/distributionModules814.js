// Missing-features Modules 8-14 (proposal rows 8-14):
//  8 Full Urdu Reports centre (RTL, English digits, A4/thermal,
//    preview = print HTML, Urdu name/address optional fields).
//  9 Company Excel Formats (per-company column builder/mapping,
//    validate, real XLSX + CSV, totals reconcile to group-report
//    definition, auto-send OFF — reminder only, error list).
// 10 Warranty Splitting (product warranty group/months/terms/serial,
//    invoice split print groups sum to the invoice total exactly,
//    reprint identical, settings terms text).
// 11 Cheque Register (received/issued, deposited/cleared/bounced,
//    due alerts, deposit bank, clear posts bank once, bounce
//    reverses + due back + optional charge, no double clear,
//    deposit slip + aging). Money moves ONLY through the existing
//    payments service (recordPayment / updateChequeStatus), so the
//    party ledger, allocations and bank account stay exact.
// 12 Samples Register (sample stock separate — never sale stock or
//    value; receive batch/expiry; issue to doctor/rep; Module 3
//    visit sample lines deduct once, idempotent; FEFO + expiry
//    alerts; doctor/rep/company reports; sample-only products
//    cannot be sold).
// 13 Shift Sales (open float / close count / variance approve,
//    Z-report, sales + cash by shift/user, credit excluded from
//    the cash equation, require-shift Off/Warn/Enforce default
//    Off — retail never blocked when Off/Warn, variance journal
//    only when approved, exactly once).
// 14 Invoice Book Serials (books + ranges issued to a user, invoice
//    uses a serial, duplicate blocked, cancelled retained,
//    missing/gap audit exact, optional setting Off/Optional/
//    Required).
// Opening/migration for cheques/samples/serials is preview-first,
// idempotent, and preview posts no money/stock. Audit rows are
// written wherever money or stock moves. Distribution add-on +
// mode gated at the route like Modules 1-7; retail counter is
// never blocked except by an explicit Enforce/Required setting
// the owner turned on (shift / serial), exactly like the existing
// require-company / require-route / require-medrep gates.
'use strict';

const crypto = require('crypto');
const { pool } = require('../db');
const { todayStr, isCalendarDate } = require('../helpers');
const { buildXlsx } = require('./xlsxWriter');
const paymentsSvc = require('./payments');
const { resolvePrintGeometry, printMetaContent } = require('./printGeometry');

const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(n(v) * 100) / 100;
const r3 = (v) => Math.round(n(v) * 1000) / 1000;
const dateOnly = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));
const nowStamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) {
  return Math.floor((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}
function fail(status, message, errors) {
  const e = new Error(message);
  e.status = status;
  e.body = { message, ...(errors ? { errors } : {}) };
  throw e;
}
const vfail = (field, message) => fail(422, message, { [field]: [message] });
const cleanDate = (v, fallback = todayStr()) => {
  const s = v ? String(v).slice(0, 10) : fallback;
  return isCalendarDate(s) ? s : null;
};
const cleanId = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const x = Number(v);
  return Number.isInteger(x) && x > 0 ? x : NaN;
};
const cleanStr = (v, max = 255) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s.slice(0, max);
};
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const escCsv = (v) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
// English digits always (Module 8 rule): en-PK grouping, never Urdu numerals.
const fmtMoney = (v) => n(v).toLocaleString('en-PK',
  { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtQty = (v) => {
  const x = r3(v);
  return Number.isInteger(x) ? String(x) : String(x);
};

// ---- Permissions (proposal rows 8-14) ----
const MODULES814_PERMISSIONS = [
  'printing.urdu_reports', 'printing.urdu_reports.view',
  'distribution.excel_formats', 'distribution.excel_formats.view',
  'distribution.excel_formats.manage',
  'sales.warranty', 'sales.warranty.view', 'sales.warranty.manage',
  'money.cheques', 'money.cheques.view', 'money.cheques.manage',
  'distribution.samples', 'distribution.samples.view',
  'distribution.samples.manage',
  'money.shifts', 'money.shifts.view', 'money.shifts.manage',
  'money.shifts.approve',
  'sales.invoice_books', 'sales.invoice_books.view',
  'sales.invoice_books.manage',
];

const SETTINGS_COLUMNS = [
  ['store_urdu_name', 'VARCHAR(255) NULL'],
  ['store_urdu_address', 'TEXT NULL'],
  ['urdu_reports_paper_default', "VARCHAR(16) NOT NULL DEFAULT 'a4'"],
  ['excel_formats_reminder_enabled', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['excel_formats_reminder_day', 'INT NOT NULL DEFAULT 1'],
  ['warranty_split_enabled', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['warranty_terms_text', 'TEXT NULL'],
  ['cheque_bounce_charge', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['cheque_due_alert_days', 'INT NOT NULL DEFAULT 3'],
  ['samples_expiry_alert_days', 'INT NOT NULL DEFAULT 30'],
  ['shift_require_mode', "VARCHAR(16) NOT NULL DEFAULT 'off'"],
  ['shift_variance_approval_required', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['invoice_book_mode', "VARCHAR(16) NOT NULL DEFAULT 'off'"],
];
const SHIFT_MODES = ['off', 'warn', 'enforce'];
const BOOK_MODES = ['off', 'optional', 'required'];
const normalizeShiftMode = (v) => (SHIFT_MODES.includes(String(v || '').toLowerCase())
  ? String(v).toLowerCase() : 'off');
const normalizeBookMode = (v) => (BOOK_MODES.includes(String(v || '').toLowerCase())
  ? String(v).toLowerCase() : 'off');

async function settingsRow(conn = pool) {
  try {
    const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    return rows[0] || {};
  } catch (_) { return {}; }
}
function modules814Settings(s = {}) {
  return {
    store_urdu_name: cleanStr(s.store_urdu_name),
    store_urdu_address: cleanStr(s.store_urdu_address, 1000),
    urdu_reports_paper_default: ['a4', 'thermal80', 'thermal58']
      .includes(String(s.urdu_reports_paper_default || '')) ? s.urdu_reports_paper_default : 'a4',
    excel_formats_reminder_enabled: Number(s.excel_formats_reminder_enabled ?? 1) === 1,
    excel_formats_reminder_day: Math.min(28, Math.max(1,
      parseInt(s.excel_formats_reminder_day, 10) || 1)),
    // Auto-send is OFF by design (Module 9): reminder only, never sent.
    excel_formats_auto_send: false,
    warranty_split_enabled: Number(s.warranty_split_enabled ?? 1) === 1,
    warranty_terms_text: cleanStr(s.warranty_terms_text, 2000),
    cheque_bounce_charge: r2(Math.max(0, n(s.cheque_bounce_charge))),
    cheque_due_alert_days: Math.min(90, Math.max(0,
      parseInt(s.cheque_due_alert_days, 10) || 0)),
    samples_expiry_alert_days: Math.min(365, Math.max(0,
      parseInt(s.samples_expiry_alert_days, 10) || 0)),
    shift_require_mode: normalizeShiftMode(s.shift_require_mode),
    shift_variance_approval_required:
      Number(s.shift_variance_approval_required ?? 1) === 1,
    invoice_book_mode: normalizeBookMode(s.invoice_book_mode),
  };
}

// ---- Schema (runtime ensure; migrations are the backstop) ----
let schemaReady = null;
function ensureModules814Schema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
      const id = isSqlite
        ? 'id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL'
        : 'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY';
      const ref = isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL';
      const money = isSqlite ? 'REAL' : 'DECIMAL(15,2)';
      const qty = isSqlite ? 'REAL' : 'DECIMAL(15,3)';
      const dt = isSqlite ? 'TEXT NULL' : 'DATETIME NULL';
      const ts = isSqlite
        ? 'created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP'
        : 'created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP';
      const engine = isSqlite ? '' : ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';
      const uniq = (name, cols) => (isSqlite
        ? `CONSTRAINT ${name} UNIQUE (${cols})` : `UNIQUE KEY ${name} (${cols})`);
      const ddl = [
        `CREATE TABLE IF NOT EXISTS company_excel_formats (
          ${id}, company_id ${ref}, name VARCHAR(255) NOT NULL,
          columns_json TEXT NOT NULL, is_default TINYINT(1) NOT NULL DEFAULT 0,
          reminder_enabled TINYINT(1) NOT NULL DEFAULT 1,
          last_downloaded_at ${dt}, last_downloaded_month VARCHAR(7) NULL,
          created_by ${ref}, ${ts},
          ${uniq('uq_excel_format_company_name', 'company_id, name')}
        )${engine}`,
        `CREATE TABLE IF NOT EXISTS warranty_groups (
          ${id}, name VARCHAR(255) NOT NULL, months INT NOT NULL DEFAULT 0,
          terms TEXT NULL, is_active TINYINT(1) NOT NULL DEFAULT 1,
          created_by ${ref}, ${ts},
          ${uniq('uq_warranty_group_name', 'name')}
        )${engine}`,
        `CREATE TABLE IF NOT EXISTS cheque_register (
          ${id}, direction VARCHAR(16) NOT NULL DEFAULT 'received',
          party_type VARCHAR(16) NOT NULL, party_id ${ref},
          payment_id ${ref}, cheque_number VARCHAR(100) NOT NULL,
          bank_name VARCHAR(255) NULL, cheque_date DATE NULL,
          amount ${money} NOT NULL DEFAULT 0,
          status VARCHAR(16) NOT NULL DEFAULT 'received',
          deposit_account_id ${ref}, deposited_at ${dt},
          cleared_at ${dt}, bounced_at ${dt}, bounce_reason TEXT NULL,
          bounce_charge ${money} NOT NULL DEFAULT 0,
          charge_ledger_id ${ref}, notes TEXT NULL,
          opening_batch_id ${ref}, created_by ${ref}, ${ts},
          ${uniq('uq_cheque_register_payment', 'payment_id')}
        )${engine}`,
        `CREATE TABLE IF NOT EXISTS sample_stock (
          ${id}, product_id ${ref}, company_id ${ref},
          batch_number VARCHAR(100) NULL, expiry_date DATE NULL,
          qty_received ${qty} NOT NULL DEFAULT 0,
          qty_on_hand ${qty} NOT NULL DEFAULT 0,
          received_date DATE NULL, source VARCHAR(255) NULL,
          notes TEXT NULL, opening_batch_id ${ref},
          created_by ${ref}, ${ts}
        )${engine}`,
        `CREATE TABLE IF NOT EXISTS sample_issues (
          ${id}, sample_stock_id ${ref}, product_id ${ref},
          doctor_id ${ref}, med_rep_id ${ref}, visit_id ${ref},
          visit_sample_id ${ref}, qty ${qty} NOT NULL DEFAULT 0,
          issue_date DATE NULL, notes TEXT NULL,
          created_by ${ref}, ${ts},
          ${uniq('uq_sample_issue_visit_sample', 'visit_sample_id')}
        )${engine}`,
        `CREATE TABLE IF NOT EXISTS shifts (
          ${id}, user_id ${ref}, shift_name VARCHAR(100) NULL,
          opened_at ${dt}, closed_at ${dt},
          opening_float ${money} NOT NULL DEFAULT 0,
          expected_cash ${money} NULL, counted_cash ${money} NULL,
          variance ${money} NULL,
          status VARCHAR(24) NOT NULL DEFAULT 'open',
          approved_by ${ref}, approved_at ${dt},
          journal_entry_id ${ref}, notes TEXT NULL, ${ts}
        )${engine}`,
        `CREATE TABLE IF NOT EXISTS invoice_books (
          ${id}, book_name VARCHAR(255) NOT NULL,
          prefix VARCHAR(32) NULL,
          serial_from INT NOT NULL, serial_to INT NOT NULL,
          issued_to_user_id ${ref}, issued_date DATE NULL,
          status VARCHAR(16) NOT NULL DEFAULT 'active',
          notes TEXT NULL, created_by ${ref}, ${ts}
        )${engine}`,
        `CREATE TABLE IF NOT EXISTS invoice_book_serials (
          ${id}, book_id ${ref}, serial_no INT NOT NULL,
          serial_label VARCHAR(64) NOT NULL,
          status VARCHAR(16) NOT NULL DEFAULT 'unused',
          sale_invoice_id ${ref}, invoice_ref VARCHAR(100) NULL,
          used_date DATE NULL, cancelled_reason TEXT NULL,
          opening_batch_id ${ref}, ${ts},
          ${uniq('uq_book_serial_no', 'book_id, serial_no')},
          ${uniq('uq_book_serial_label', 'serial_label')}
        )${engine}`,
        `CREATE TABLE IF NOT EXISTS modules814_audit (
          ${id}, module VARCHAR(32) NOT NULL, action VARCHAR(64) NOT NULL,
          entity_type VARCHAR(64) NULL, entity_id ${ref},
          detail_json TEXT NULL, user_id ${ref}, ${ts}
        )${engine}`,
        `CREATE TABLE IF NOT EXISTS modules814_opening_batches (
          ${id}, kind VARCHAR(32) NOT NULL, batch_hash VARCHAR(64) NOT NULL,
          detail_json TEXT NULL, created_by ${ref}, ${ts},
          ${uniq('uq_opening_kind_hash', 'kind, batch_hash')}
        )${engine}`,
      ];
      for (const sql of ddl) {
        // eslint-disable-next-line no-await-in-loop
        try { await pool.query(sql); } catch (_) { /* migrator backstop */ }
      }
      // Optional columns on existing tables (Urdu fields, warranty,
      // sample-only flag, invoice shift/serial tags, item serial).
      const extraCols = [
        ['settings', SETTINGS_COLUMNS],
        ['suppliers', [['urdu_name', 'VARCHAR(255) NULL'],
          ['urdu_address', 'TEXT NULL']]],
        ['products', [['warranty_group', 'VARCHAR(255) NULL'],
          ['warranty_months', 'INT NOT NULL DEFAULT 0'],
          ['warranty_terms', 'TEXT NULL'],
          ['is_sample_only', 'TINYINT(1) NOT NULL DEFAULT 0']]],
        ['sale_invoices', [['shift_id', ref],
          ['invoice_book_id', ref],
          ['invoice_book_serial', 'VARCHAR(64) NULL']]],
        ['sale_invoice_items', [['warranty_serial', 'VARCHAR(100) NULL']]],
      ];
      for (const [table, cols] of extraCols) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const [existing] = await pool.query(`SHOW COLUMNS FROM ${table}`);
          const have = new Set(existing.map((c) => c.Field));
          for (const [col, def] of cols) {
            if (!have.has(col)) {
              // eslint-disable-next-line no-await-in-loop
              try {
                await pool.query(`ALTER TABLE ${table} ADD COLUMN \`${col}\` ${def}`);
              } catch (_) { /* migrator backstop */ }
            }
          }
        } catch (_) { /* table absent on a bare DB */ }
      }
      // Cash Short/Over chart account for approved shift variance.
      try {
        await pool.query(
          `INSERT IGNORE INTO chart_of_accounts
             (code, name, account_type, sub_type, normal_balance, system_key,
              opening_balance, is_system, is_active, description)
           VALUES ('5450', 'Cash Short / Over (Shift Variance)', 'expense',
             'cash_short_over', 'debit', 'cash_short_over', 0, 1, 1,
             'Approved counter shift cash variance only')`);
      } catch (_) { /* chart absent on a bare DB */ }
      for (const name of MODULES814_PERMISSIONS) {
        // eslint-disable-next-line no-await-in-loop
        try {
          await pool.query(
            "INSERT IGNORE INTO permissions (name, guard_name) VALUES (?, 'sanctum')",
            [name]);
        } catch (_) { /* permissions absent on bare DB */ }
      }
      try {
        await pool.query(
          `INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
           SELECT p.id, r.id FROM permissions p, roles r
            WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
              AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
              AND p.name IN (${MODULES814_PERMISSIONS.map(() => '?').join(', ')})`,
          MODULES814_PERMISSIONS);
      } catch (_) { /* roles absent on bare DB */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

async function audit(conn, module, action, entityType, entityId, detail, user) {
  try {
    await conn.query(
      `INSERT INTO modules814_audit
         (module, action, entity_type, entity_id, detail_json, user_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [module, action, entityType || null, entityId || null,
        detail ? JSON.stringify(detail).slice(0, 4000) : null,
        user ? user.id : null]);
  } catch (_) { /* audit never blocks money/stock */ }
}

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

// ================= Module 8: Full Urdu Reports =================
const URDU_REPORTS = [
  { key: 'sales', name: 'Sales', urdu: 'فروخت کی رپورٹ' },
  { key: 'purchase', name: 'Purchase', urdu: 'خریداری کی رپورٹ' },
  { key: 'stock', name: 'Stock', urdu: 'اسٹاک کی رپورٹ' },
  { key: 'customer_ledger', name: 'Customer Ledger (Due)', urdu: 'کسٹمر کھاتہ (بقایا)' },
  { key: 'supplier_ledger', name: 'Supplier Ledger (Payable)', urdu: 'سپلائر کھاتہ (قابل ادائیگی)' },
  { key: 'recovery', name: 'Recovery', urdu: 'وصولی کی رپورٹ' },
  { key: 'daybook', name: 'Day Book', urdu: 'روزنامچہ' },
  { key: 'group', name: 'Group (Company / Town / Salesman)', urdu: 'گروپ رپورٹ' },
  { key: 'matrix', name: 'Sales Matrix Summary', urdu: 'سیلز میٹرکس خلاصہ' },
];
const PAPER = {
  a4: { label: 'A4', page: 'A4 portrait', widthMm: 210, printableMm: 190, marginMm: 10, fontPx: 12 },
  // Thermal content sits INSIDE the left-origin head span, exactly
  // like invoices (full-test C-2): 80mm roll left 2 + content 68 =
  // right edge 70; 58mm left 2 + content 46 = right 48. The old
  // 72mm@4mm / 48mm@5mm spans (76/53) clipped on the shop printer.
  thermal80: { label: 'Thermal 80mm', page: '80mm auto', widthMm: 80, printableMm: 68, marginMm: 2, fontPx: 10 },
  thermal58: { label: 'Thermal 58mm', page: '58mm auto', widthMm: 58, printableMm: 46, marginMm: 2, fontPx: 9 },
};
const paperOf = (v) => (PAPER[String(v || '')] ? String(v) : 'a4');

// One geometry authority for every Modules 8-14 printable: the same
// resolvePrintGeometry as invoices, so printer calibration and the
// font-scale setting (70 = smaller text, geometry unmoved) apply
// here too, and Electron reads the same karobar-print-config meta.
function printLayout(paper, setting = {}) {
  const key = paperOf(paper);
  const p = PAPER[key];
  const thermal = key !== 'a4';
  const geometry = resolvePrintGeometry(setting || {}, {
    paper: thermal ? 'thermal' : 'a4',
    template: 'standard',
    overrides: thermal ? { print_paper_size_mm: p.widthMm } : {},
  });
  return {
    key, p, geometry,
    contentMm: geometry.contentWidthMm,
    leftMm: geometry.leftOffsetMm,
    fontPx: Math.max(6, Math.round(p.fontPx * geometry.fontScale / 100)),
    pageCss: geometry.pageCss,
    meta: escHtml(printMetaContent(geometry, { document: 'distribution-modules814' })),
  };
}

// Net sale value of a line: sub_total minus its pro-rata share of the
// bill discount — the Group Reports / Modules 4-7 definition, so Urdu
// and Excel totals reconcile with Group Reports to the paisa.
const lineNetExpr = `CASE WHEN si.gross_amount > 0
  THEN sii.sub_total - (COALESCE(si.discount_amount,0) * sii.sub_total / si.gross_amount)
  ELSE sii.sub_total END`;

async function urduReportData(conn, { report = 'sales', from = null, to = null } = {}) {
  const meta = URDU_REPORTS.find((r) => r.key === report);
  if (!meta) vfail('report', 'Choose a report from the list.');
  const f = cleanDate(from, addDays(todayStr(), -29));
  const t = cleanDate(to, todayStr());
  if (!f || !t || f > t) vfail('from', 'Choose a correct date range.');
  const s = modules814Settings(await settingsRow(conn));
  const shop = {
    name: s.store_urdu_name || (await settingsRow(conn)).store_name || 'Karobar',
    address: s.store_urdu_address || (await settingsRow(conn)).address || '',
  };
  let columns = []; let rows = []; let totals = null; let note = '';
  const C = (key, label, urdu, format = 'money') => ({ key, label, urdu, format });
  if (report === 'sales') {
    columns = [C('date', 'Date', 'تاریخ', 'text'), C('bills', 'Bills', 'بل', 'int'),
      C('gross', 'Gross', 'کل رقم'), C('discount', 'Discount', 'رعایت'),
      C('tax', 'Tax', 'ٹیکس'), C('total', 'Total', 'میزان'),
      C('received', 'Received', 'وصول'), C('due', 'Due', 'بقایا')];
    const [r] = await conn.query(
      `SELECT date AS d, COUNT(*) bills, SUM(gross_amount) gross,
              SUM(COALESCE(discount_amount,0)+COALESCE(item_discount,0)) discount,
              SUM(COALESCE(tax_amount,0)) tax, SUM(total) total,
              SUM(COALESCE(total_receive,0)) received
         FROM sale_invoices
        WHERE date BETWEEN ? AND ? AND COALESCE(status,'') <> 'reversed'
        GROUP BY date ORDER BY date`, [f, t]);
    rows = r.map((x) => ({
      date: dateOnly(x.d), bills: n(x.bills), gross: r2(x.gross),
      discount: r2(x.discount), tax: r2(x.tax), total: r2(x.total),
      received: r2(x.received), due: r2(n(x.total) - n(x.received)),
    }));
  } else if (report === 'purchase') {
    columns = [C('date', 'Date', 'تاریخ', 'text'), C('bills', 'Bills', 'بل', 'int'),
      C('total', 'Total', 'میزان'), C('paid', 'Paid', 'ادا شدہ'),
      C('payable', 'Payable', 'قابل ادائیگی')];
    const [r] = await conn.query(
      `SELECT posted_date AS d, COUNT(*) bills, SUM(total_amount) total,
              SUM(COALESCE(total_paid,0)) paid
         FROM purchase_invoices
        WHERE posted_date BETWEEN ? AND ? AND COALESCE(status,'') <> 'reversed'
        GROUP BY posted_date ORDER BY posted_date`, [f, t]);
    rows = r.map((x) => ({
      date: dateOnly(x.d), bills: n(x.bills), total: r2(x.total),
      paid: r2(x.paid), payable: r2(n(x.total) - n(x.paid)),
    }));
  } else if (report === 'stock') {
    columns = [C('product', 'Product', 'پروڈکٹ', 'text'), C('code', 'Code', 'کوڈ', 'text'),
      C('qty', 'Qty', 'مقدار', 'qty'), C('cost_value', 'Cost Value', 'لاگت قیمت'),
      C('sale_value', 'Sale Value', 'فروخت قیمت')];
    const [r] = await conn.query(
      `SELECT name, product_code, quantity,
              COALESCE(NULLIF(avg_price,0), unit_purchase_price, 0) cost,
              COALESCE(unit_sale_price,0) price
         FROM products ORDER BY name LIMIT 1000`);
    rows = r.map((x) => ({
      product: x.name, code: x.product_code || '', qty: r3(x.quantity),
      cost_value: r2(n(x.quantity) * n(x.cost)),
      sale_value: r2(n(x.quantity) * n(x.price)),
    }));
    note = 'Sample stock is never included in sale stock or its value.';
  } else if (report === 'customer_ledger' || report === 'supplier_ledger') {
    const cust = report === 'customer_ledger';
    columns = [C('party', cust ? 'Customer' : 'Supplier', cust ? 'کسٹمر' : 'سپلائر', 'text'),
      C('address', 'Address', 'پتہ', 'text'), C('bills', 'Bills', 'بل', 'int'),
      C('total', 'Total', 'میزان'),
      C('settled', cust ? 'Received' : 'Paid', cust ? 'وصول' : 'ادا شدہ'),
      C('balance', cust ? 'Due' : 'Payable', cust ? 'بقایا' : 'قابل ادائیگی')];
    const [r] = cust
      ? await conn.query(
        `SELECT c.name, c.urdu_name, c.address, c.urdu_address,
                COUNT(si.id) bills, COALESCE(SUM(si.total),0) total,
                COALESCE(SUM(si.total_receive),0) settled
           FROM customers c
           LEFT JOIN sale_invoices si ON si.customer_id = c.id
             AND si.date BETWEEN ? AND ? AND COALESCE(si.status,'') <> 'reversed'
          GROUP BY c.id ORDER BY (total - settled) DESC, c.name LIMIT 1000`, [f, t])
      : await conn.query(
        `SELECT s.name, s.urdu_name, s.address, s.urdu_address,
                COUNT(pi.id) bills, COALESCE(SUM(pi.total_amount),0) total,
                COALESCE(SUM(pi.total_paid),0) settled
           FROM suppliers s
           LEFT JOIN purchase_invoices pi ON pi.supplier_id = s.id
             AND pi.posted_date BETWEEN ? AND ? AND COALESCE(pi.status,'') <> 'reversed'
          GROUP BY s.id ORDER BY (total - settled) DESC, s.name LIMIT 1000`, [f, t]);
    rows = r.filter((x) => n(x.bills) > 0 || r2(n(x.total) - n(x.settled)) !== 0)
      .map((x) => ({
        party: x.urdu_name || x.name,
        address: x.urdu_address || x.address || '',
        bills: n(x.bills), total: r2(x.total), settled: r2(x.settled),
        balance: r2(n(x.total) - n(x.settled)),
      }));
    note = 'Balance = bill totals minus received/paid on those bills (header truth).';
  } else if (report === 'recovery') {
    columns = [C('date', 'Date', 'تاریخ', 'text'), C('method', 'Method', 'طریقہ', 'text'),
      C('payments', 'Payments', 'ادائیگیاں', 'int'), C('amount', 'Amount', 'رقم')];
    const [r] = await conn.query(
      `SELECT payment_date AS d, payment_method method, COUNT(*) payments,
              SUM(amount) amount
         FROM payments
        WHERE party_type = 'customer' AND status = 'posted'
          AND payment_method <> 'credit_note'
          AND NOT (payment_method = 'cheque'
                   AND COALESCE(cheque_status,'pending') <> 'cleared')
          AND payment_date BETWEEN ? AND ?
        GROUP BY payment_date, payment_method
        ORDER BY payment_date, payment_method`, [f, t]);
    rows = r.map((x) => ({
      date: dateOnly(x.d), method: x.method, payments: n(x.payments),
      amount: r2(x.amount),
    }));
    note = 'Only cleared cheques count as recovery money.';
  } else if (report === 'daybook') {
    columns = [C('date', 'Date', 'تاریخ', 'text'), C('sales', 'Sales', 'فروخت'),
      C('purchase', 'Purchase', 'خریداری'), C('recovery', 'Recovery', 'وصولی'),
      C('supplier_paid', 'Supplier Paid', 'سپلائر ادائیگی'),
      C('net', 'Net Cash Effect', 'خالص اثر')];
    const [sales] = await conn.query(
      `SELECT date d, SUM(total) v FROM sale_invoices
        WHERE date BETWEEN ? AND ? AND COALESCE(status,'') <> 'reversed'
        GROUP BY date`, [f, t]);
    const [purch] = await conn.query(
      `SELECT posted_date d, SUM(total_amount) v FROM purchase_invoices
        WHERE posted_date BETWEEN ? AND ? AND COALESCE(status,'') <> 'reversed'
        GROUP BY posted_date`, [f, t]);
    const [pays] = await conn.query(
      `SELECT payment_date d, party_type, SUM(amount) v FROM payments
        WHERE status = 'posted' AND payment_method <> 'credit_note'
          AND NOT (payment_method = 'cheque'
                   AND COALESCE(cheque_status,'pending') <> 'cleared')
          AND payment_date BETWEEN ? AND ?
        GROUP BY payment_date, party_type`, [f, t]);
    const byDate = new Map();
    const put = (d, k, v) => {
      const key = dateOnly(d);
      if (!byDate.has(key)) {
        byDate.set(key, { date: key, sales: 0, purchase: 0, recovery: 0, supplier_paid: 0 });
      }
      byDate.get(key)[k] = r2(byDate.get(key)[k] + n(v));
    };
    sales.forEach((x) => put(x.d, 'sales', x.v));
    purch.forEach((x) => put(x.d, 'purchase', x.v));
    pays.forEach((x) => put(x.d, x.party_type === 'customer' ? 'recovery' : 'supplier_paid', x.v));
    rows = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
      .map((x) => ({ ...x, net: r2(x.recovery - x.supplier_paid) }));
  } else if (report === 'group') {
    columns = [C('group', 'Group', 'گروپ', 'text'), C('name', 'Name', 'نام', 'text'),
      C('bills', 'Bills', 'بل', 'int'), C('qty', 'Qty', 'مقدار', 'qty'),
      C('bonus', 'Bonus', 'بونس', 'qty'), C('net_sale', 'Net Sale', 'خالص فروخت')];
    const dims = [
      ['Company / کمپنی', `COALESCE(comp.name, 'Not Set')`,
        `LEFT JOIN brands b ON b.id = p.brand_id
         LEFT JOIN distribution_company_brands dcb ON dcb.brand_id = b.id
         LEFT JOIN distribution_companies comp ON comp.id = dcb.company_id`],
      ['Town / شہر', `COALESCE(si.distribution_town_name, 'Not Set')`, ''],
      ['Salesman / سیلزمین', `COALESCE(si.distribution_salesman_name, 'Not Set')`, ''],
    ];
    rows = [];
    for (const [label, expr, join] of dims) {
      // eslint-disable-next-line no-await-in-loop
      const [r] = await conn.query(
        `SELECT ${expr} AS grp_name, COUNT(DISTINCT si.id) bills,
                SUM(sii.quantity) qty, SUM(COALESCE(sii.bonus,0)) bonus,
                SUM(${lineNetExpr}) net_sale
           FROM sale_invoice_items sii
           JOIN sale_invoices si ON si.id = sii.sale_invoice_id
           LEFT JOIN products p ON p.id = sii.product_id ${join}
          WHERE si.date BETWEEN ? AND ? AND COALESCE(si.status,'') <> 'reversed'
          GROUP BY grp_name ORDER BY net_sale DESC`, [f, t]);
      for (const x of r) {
        rows.push({
          group: label, name: x.grp_name, bills: n(x.bills), qty: r3(x.qty),
          bonus: r3(x.bonus), net_sale: r2(x.net_sale),
        });
      }
    }
    note = 'Net sale = line value minus bill-discount share (Group Reports definition). Each group dimension sums to the same net sale.';
  } else if (report === 'matrix') {
    columns = [C('product', 'Product', 'پروڈکٹ', 'text'),
      C('qty', 'Qty', 'مقدار', 'qty'), C('bonus', 'Bonus', 'بونس', 'qty'),
      C('net_sale', 'Net Sale', 'خالص فروخت'), C('last_date', 'Last Sale', 'آخری فروخت', 'text')];
    const [r] = await conn.query(
      `SELECT COALESCE(p.name,'Not Set') grp_name, SUM(sii.quantity) qty,
              SUM(COALESCE(sii.bonus,0)) bonus,
              SUM(${lineNetExpr}) net_sale, MAX(si.date) last_date
         FROM sale_invoice_items sii
         JOIN sale_invoices si ON si.id = sii.sale_invoice_id
         LEFT JOIN products p ON p.id = sii.product_id
        WHERE si.date BETWEEN ? AND ? AND COALESCE(si.status,'') <> 'reversed'
        GROUP BY grp_name ORDER BY net_sale DESC LIMIT 500`, [f, t]);
    rows = r.map((x) => ({
      product: x.grp_name, qty: r3(x.qty), bonus: r3(x.bonus),
      net_sale: r2(x.net_sale), last_date: dateOnly(x.last_date),
    }));
  }
  totals = {};
  for (const c of columns) {
    totals[c.key] = c.format === 'text'
      ? (c === columns[0] ? 'میزان / Total' : '')
      : r2(rows.reduce((sum, x) => sum + n(x[c.key]), 0));
  }
  if (report === 'group') {
    // Three dimensions of the same money: totals row shows one dimension.
    const companyRows = rows.filter((x) => x.group.startsWith('Company'));
    totals.net_sale = r2(companyRows.reduce((s2, x) => s2 + x.net_sale, 0));
    totals.qty = r3(companyRows.reduce((s2, x) => s2 + x.qty, 0));
    totals.bonus = r3(companyRows.reduce((s2, x) => s2 + x.bonus, 0));
    totals.bills = companyRows.reduce((s2, x) => s2 + x.bills, 0);
  }
  return {
    report, title: meta.name, title_urdu: meta.urdu,
    from: f, to: t, shop, columns, rows, totals, note,
    digits: 'english', direction: 'rtl',
  };
}

// Preview HTML IS the print HTML (one renderer; print only adds the
// auto-print script). RTL, English digits, fixed table layout inside
// the printable width so nothing clips on A4 or thermal.
function urduReportHtml(data, { paper = 'a4', print = false, setting = {} } = {}) {
  const L = printLayout(paper, setting);
  const p = { ...L.p, fontPx: L.fontPx };
  const cell = (v, format) => {
    if (v === '' || v === null || v === undefined) return '';
    if (format === 'money') return fmtMoney(v);
    if (format === 'qty') return fmtQty(v);
    if (format === 'int') return String(Math.round(n(v)));
    return escHtml(v);
  };
  const head = data.columns.map((c) => `<th>${escHtml(c.urdu)}<br><span class="en">${escHtml(c.label)}</span></th>`).join('');
  const body = data.rows.map((row) => `<tr>${data.columns.map((c) =>
    `<td class="${c.format === 'text' ? 't' : 'num'}" dir="${c.format === 'text' ? 'auto' : 'ltr'}">${cell(row[c.key], c.format)}</td>`).join('')}</tr>`).join('');
  const foot = `<tr class="total">${data.columns.map((c) =>
    `<td class="${c.format === 'text' ? 't' : 'num'}" dir="${c.format === 'text' ? 'auto' : 'ltr'}">${cell(data.totals[c.key], c.format)}</td>`).join('')}</tr>`;
  return `<!doctype html><html lang="ur" dir="rtl"><head><meta charset="utf-8">
<meta name="karobar-print-config" content="${L.meta}">
<title>${escHtml(data.title_urdu)}</title>
<style>
${L.pageCss}
* { box-sizing: border-box; }
body { font-family: "Noto Nastaliq Urdu", Arial, sans-serif; color: #111;
  margin: 0 0 0 ${L.leftMm}mm; width: ${L.contentMm}mm; max-width: ${L.contentMm}mm;
  font-size: ${p.fontPx}px; line-height: 1.9; }
h1 { font-size: ${p.fontPx + 6}px; margin: 0; text-align: center; }
h2 { font-size: ${p.fontPx + 3}px; margin: 2px 0; text-align: center; }
.sub { text-align: center; font-size: ${p.fontPx - 1}px; color: #333; margin: 0 0 6px; }
table { border-collapse: collapse; width: 100%; table-layout: fixed; }
th { background: #164e63; color: #fff; padding: 4px 3px; font-weight: 700;
  word-break: break-word; overflow-wrap: anywhere; }
th .en { font-size: ${p.fontPx - 2}px; font-weight: 400; }
td { border-bottom: 1px solid #ccc; padding: 3px; word-break: break-word;
  overflow-wrap: anywhere; vertical-align: top; }
td.num { text-align: left; font-variant-numeric: tabular-nums; }
td.t { text-align: right; }
tr.total td { font-weight: 800; border-top: 2px solid #164e63; background: #ecfeff; }
.note { font-size: ${p.fontPx - 1}px; color: #444; }
@media print { button { display: none; } }
</style></head><body data-paper="${L.key}" data-printable-mm="${L.contentMm}">
<h1>${escHtml(data.shop.name)}</h1>
${data.shop.address ? `<p class="sub">${escHtml(data.shop.address)}</p>` : ''}
<h2>${escHtml(data.title_urdu)}</h2>
<p class="sub" dir="ltr">${escHtml(data.from)} to ${escHtml(data.to)} · ${escHtml(p.label)}</p>
<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody><tfoot>${foot}</tfoot></table>
${data.note ? `<p class="note" dir="ltr">${escHtml(data.note)}</p>` : ''}
${print ? '<script>window.addEventListener("load",()=>setTimeout(()=>window.print(),150));</script>' : ''}
</body></html>`;
}

// ================= Module 9: Company Excel Formats =================
const EXCEL_COLUMNS = [
  { key: 'product_code', label: 'Product Code', format: 'text' },
  { key: 'product_name', label: 'Product Name', format: 'text' },
  { key: 'company', label: 'Company', format: 'text' },
  { key: 'pack_size', label: 'Pack Size', format: 'int' },
  { key: 'purchase_qty', label: 'Purchase Qty', format: 'qty' },
  { key: 'purchase_value', label: 'Purchase Value', format: 'money' },
  { key: 'sale_qty', label: 'Sale Qty', format: 'qty' },
  { key: 'bonus_qty', label: 'Bonus Qty', format: 'qty' },
  { key: 'return_qty', label: 'Return Qty', format: 'qty' },
  { key: 'net_sale_value', label: 'Net Sale Value', format: 'money' },
  { key: 'closing_qty', label: 'Closing Stock Qty', format: 'qty' },
  { key: 'nearest_expiry', label: 'Nearest Expiry', format: 'text' },
];
const EXCEL_COLUMN_KEYS = EXCEL_COLUMNS.map((c) => c.key);

function validateExcelColumns(input) {
  const errors = [];
  if (!Array.isArray(input) || !input.length) {
    return { columns: [], errors: ['Pick at least one column.'] };
  }
  const seen = new Set(); const columns = [];
  for (const item of input) {
    const key = typeof item === 'string' ? item : item?.key;
    const heading = typeof item === 'string' ? null : cleanStr(item?.heading, 80);
    if (!EXCEL_COLUMN_KEYS.includes(key)) {
      errors.push(`Unknown column: ${String(key || '(blank)')}`);
      continue;
    }
    if (seen.has(key)) { errors.push(`Column repeated: ${key}`); continue; }
    seen.add(key);
    const def = EXCEL_COLUMNS.find((c) => c.key === key);
    columns.push({ key, heading: heading || def.label, format: def.format });
  }
  return { columns, errors };
}

async function companyExcelData(conn, { companyId, month }) {
  const cid = cleanId(companyId);
  if (!cid || Number.isNaN(cid)) vfail('company_id', 'Choose a company.');
  const m = String(month || todayStr().slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) {
    vfail('month', 'Choose a real month like 2027-01 (month 01 to 12).');
  }
  const [y, mo] = m.split('-').map(Number);
  const from = `${m}-01`;
  const to = `${m}-${String(new Date(Date.UTC(y, mo, 0)).getUTCDate()).padStart(2, '0')}`;
  const [compRows] = await conn.query(
    'SELECT * FROM distribution_companies WHERE id = ? LIMIT 1', [cid]);
  if (!compRows.length) vfail('company_id', 'That company was not found.');
  const company = compRows[0];
  const [products] = await conn.query(
    `SELECT p.id, p.product_code, p.name, p.pack_size, p.quantity
       FROM products p
       JOIN distribution_company_brands dcb ON dcb.brand_id = p.brand_id
      WHERE dcb.company_id = ? ORDER BY p.name`, [cid]);
  const errors = [];
  if (!products.length) {
    errors.push('No products are linked to this company (link its brands first).');
  }
  const byId = new Map(products.map((p) => [Number(p.id), {
    product_code: p.product_code || '', product_name: p.name,
    company: company.name, pack_size: n(p.pack_size),
    purchase_qty: 0, purchase_value: 0, sale_qty: 0, bonus_qty: 0,
    return_qty: 0, net_sale_value: 0, closing_qty: r3(p.quantity),
    nearest_expiry: '',
  }]));
  for (const p of products) {
    if (!p.product_code) errors.push(`Product "${p.name}" has no product code.`);
  }
  if (products.length) {
    const ids = products.map((p) => Number(p.id));
    const ph = ids.map(() => '?').join(',');
    const [purch] = await conn.query(
      `SELECT pii.product_id, SUM(pii.quantity) qty, SUM(pii.sub_total) value
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.purchase_invoice_id
        WHERE pii.product_id IN (${ph}) AND pi.posted_date BETWEEN ? AND ?
          AND COALESCE(pi.status,'') <> 'reversed'
        GROUP BY pii.product_id`, [...ids, from, to]);
    purch.forEach((x) => {
      const row = byId.get(Number(x.product_id));
      if (row) { row.purchase_qty = r3(x.qty); row.purchase_value = r2(x.value); }
    });
    const [sales] = await conn.query(
      `SELECT sii.product_id, SUM(sii.quantity) qty,
              SUM(COALESCE(sii.bonus,0)) bonus, SUM(${lineNetExpr}) net
         FROM sale_invoice_items sii
         JOIN sale_invoices si ON si.id = sii.sale_invoice_id
        WHERE sii.product_id IN (${ph}) AND si.date BETWEEN ? AND ?
          AND COALESCE(si.status,'') <> 'reversed'
        GROUP BY sii.product_id`, [...ids, from, to]);
    sales.forEach((x) => {
      const row = byId.get(Number(x.product_id));
      if (row) {
        row.sale_qty = r3(x.qty); row.bonus_qty = r3(x.bonus);
        row.net_sale_value = r2(x.net);
      }
    });
    try {
      const [rets] = await conn.query(
        `SELECT sri.product_id, SUM(sri.unit_return_quantity) qty
           FROM sale_return_items sri
           JOIN sale_returns sr ON sr.id = sri.sale_return_id
          WHERE sri.product_id IN (${ph}) AND sr.date BETWEEN ? AND ?
          GROUP BY sri.product_id`, [...ids, from, to]);
      rets.forEach((x) => {
        const row = byId.get(Number(x.product_id));
        if (row) row.return_qty = r3(x.qty);
      });
    } catch (_) { /* return items shape differs on bare DB */ }
    const [exp] = await conn.query(
      `SELECT product_id, MIN(expiry_date) expiry FROM batches
        WHERE product_id IN (${ph}) AND quantity > 0
          AND expiry_date IS NOT NULL AND expiry_date <> ''
        GROUP BY product_id`, ids).catch(() => [[]]);
    exp.forEach((x) => {
      const row = byId.get(Number(x.product_id));
      if (row) row.nearest_expiry = dateOnly(x.expiry) || '';
    });
  }
  const rows = [...byId.values()];
  const totals = {};
  for (const c of EXCEL_COLUMNS) {
    totals[c.key] = c.format === 'text' || c.key === 'pack_size'
      ? (c.key === 'product_name' ? 'Total' : '')
      : r2(rows.reduce((s2, x) => s2 + n(x[c.key]), 0));
  }
  return { company: { id: cid, name: company.name, code: company.code || null },
    month: m, from, to, rows, totals, errors };
}

function excelFormatFile(data, columns, format) {
  const table = {
    title: `${data.company.name} ${data.month}`,
    subtitle: `${data.from} to ${data.to}`,
    columns: columns.map((c) => ({ key: c.key, label: c.heading, format: c.format })),
    rows: data.rows, totals: data.totals,
  };
  if (format === 'xlsx') {
    return buildXlsx([{
      name: 'Company Format',
      titleRows: [data.company.name, `Month ${data.month}`, `${data.from} to ${data.to}`],
      columns: table.columns.map((c) => ({
        header: c.label, width: c.format === 'text' ? 30 : 16,
        format: c.format === 'int' ? 'int' : c.format === 'qty' ? 'qty'
          : c.format === 'money' ? 'money' : 'text',
      })),
      rows: table.rows.map((row) => table.columns.map((c) => row[c.key] ?? '')),
      totalsRow: table.columns.map((c) => table.totals[c.key] ?? ''),
    }], { title: table.title });
  }
  const lines = [table.columns.map((c) => escCsv(c.label)).join(',')];
  for (const row of table.rows) {
    lines.push(table.columns.map((c) => escCsv(row[c.key] ?? '')).join(','));
  }
  lines.push(table.columns.map((c) => escCsv(table.totals[c.key] ?? '')).join(','));
  return lines.join('\n');
}

async function listExcelFormats(conn, companyId = null) {
  const where = companyId ? 'WHERE f.company_id = ?' : '';
  const [rows] = await conn.query(
    `SELECT f.*, c.name AS company_name FROM company_excel_formats f
       LEFT JOIN distribution_companies c ON c.id = f.company_id
      ${where} ORDER BY c.name, f.name`, companyId ? [companyId] : []);
  return rows.map((r) => ({
    ...r, columns: JSON.parse(r.columns_json || '[]'),
    is_default: Number(r.is_default) === 1,
    reminder_enabled: Number(r.reminder_enabled) === 1,
    auto_send: false,
  }));
}
async function saveExcelFormat(conn, data, user) {
  const cid = cleanId(data.company_id);
  if (!cid || Number.isNaN(cid)) vfail('company_id', 'Choose a company.');
  const name = cleanStr(data.name, 120);
  if (!name) vfail('name', 'Give the format a name.');
  const { columns, errors } = validateExcelColumns(data.columns);
  if (errors.length) fail(422, errors.join(' '), { columns: errors });
  const [comp] = await conn.query(
    'SELECT id FROM distribution_companies WHERE id = ? LIMIT 1', [cid]);
  if (!comp.length) vfail('company_id', 'That company was not found.');
  const id = cleanId(data.id);
  if (id) {
    const [ex] = await conn.query(
      'SELECT id FROM company_excel_formats WHERE id = ? LIMIT 1', [id]);
    if (!ex.length) vfail('id', 'That format was not found.');
    await conn.query(
      `UPDATE company_excel_formats SET company_id = ?, name = ?,
         columns_json = ?, is_default = ?, reminder_enabled = ?
       WHERE id = ?`,
      [cid, name, JSON.stringify(columns), data.is_default ? 1 : 0,
        data.reminder_enabled === false ? 0 : 1, id]);
  } else {
    const [dup] = await conn.query(
      'SELECT id FROM company_excel_formats WHERE company_id = ? AND name = ? LIMIT 1',
      [cid, name]);
    if (dup.length) vfail('name', 'A format with this name already exists for this company.');
    const [ins] = await conn.query(
      `INSERT INTO company_excel_formats
         (company_id, name, columns_json, is_default, reminder_enabled, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [cid, name, JSON.stringify(columns), data.is_default ? 1 : 0,
        data.reminder_enabled === false ? 0 : 1, user ? user.id : null]);
    data.id = ins.insertId;
  }
  if (data.is_default) {
    await conn.query(
      'UPDATE company_excel_formats SET is_default = 0 WHERE company_id = ? AND id <> ?',
      [cid, data.id || id]);
  }
  await audit(conn, 'excel_formats', 'save_format', 'company_excel_format',
    data.id || id, { company_id: cid, name, columns: columns.map((c) => c.key) }, user);
  const all = await listExcelFormats(conn, cid);
  return all.find((f) => Number(f.id) === Number(data.id || id));
}
// Reminder only — nothing is ever auto-sent (Module 9 rule).
async function excelReminders(conn, today = todayStr()) {
  const s = modules814Settings(await settingsRow(conn));
  if (!s.excel_formats_reminder_enabled) return { reminders: [], auto_send: false };
  const day = Number(today.slice(8, 10));
  const month = today.slice(0, 7);
  const formats = await listExcelFormats(conn);
  const reminders = formats
    .filter((f) => f.reminder_enabled && day >= s.excel_formats_reminder_day
      && f.last_downloaded_month !== month)
    .map((f) => ({
      format_id: f.id, company_id: f.company_id, company_name: f.company_name,
      format_name: f.name, month,
      message: `Download ${f.company_name} Excel format "${f.name}" for ${month}. Nothing is sent automatically.`,
    }));
  return { reminders, auto_send: false, reminder_day: s.excel_formats_reminder_day };
}

// ================= Module 10: Warranty Splitting =================
async function listWarrantyGroups(conn) {
  const [rows] = await conn.query(
    'SELECT * FROM warranty_groups ORDER BY name');
  return rows.map((r) => ({ ...r, is_active: Number(r.is_active) === 1 }));
}
async function saveWarrantyGroup(conn, data, user) {
  const name = cleanStr(data.name, 120);
  if (!name) vfail('name', 'Give the warranty group a name.');
  const months = Math.max(0, parseInt(data.months, 10) || 0);
  const terms = cleanStr(data.terms, 2000);
  const id = cleanId(data.id);
  if (id) {
    await conn.query(
      'UPDATE warranty_groups SET name = ?, months = ?, terms = ?, is_active = ? WHERE id = ?',
      [name, months, terms, data.is_active === false ? 0 : 1, id]);
  } else {
    const [dup] = await conn.query(
      'SELECT id FROM warranty_groups WHERE name = ? LIMIT 1', [name]);
    if (dup.length) vfail('name', 'That warranty group already exists.');
    const [ins] = await conn.query(
      `INSERT INTO warranty_groups (name, months, terms, is_active, created_by)
       VALUES (?, ?, ?, 1, ?)`, [name, months, terms, user ? user.id : null]);
    data.id = ins.insertId;
  }
  await audit(conn, 'warranty', 'save_group', 'warranty_group',
    data.id || id, { name, months }, user);
  return (await listWarrantyGroups(conn))
    .find((g) => Number(g.id) === Number(data.id || id));
}
async function assignProductWarranty(conn, data, user) {
  const pid = cleanId(data.product_id);
  if (!pid || Number.isNaN(pid)) vfail('product_id', 'Choose a product.');
  const [p] = await conn.query('SELECT id, name FROM products WHERE id = ? LIMIT 1', [pid]);
  if (!p.length) vfail('product_id', 'That product was not found.');
  const group = cleanStr(data.warranty_group, 120);
  let months = Math.max(0, parseInt(data.warranty_months, 10) || 0);
  let terms = cleanStr(data.warranty_terms, 2000);
  if (group && data.warranty_months === undefined) {
    const [g] = await conn.query(
      'SELECT months, terms FROM warranty_groups WHERE name = ? LIMIT 1', [group]);
    if (g.length) { months = n(g[0].months); terms = terms || g[0].terms; }
  }
  await conn.query(
    'UPDATE products SET warranty_group = ?, warranty_months = ?, warranty_terms = ? WHERE id = ?',
    [group, months, terms, pid]);
  await audit(conn, 'warranty', 'assign_product', 'product', pid,
    { group, months }, user);
  const [rows] = await conn.query(
    `SELECT id, name, product_code, warranty_group, warranty_months,
            warranty_terms FROM products WHERE id = ? LIMIT 1`, [pid]);
  return rows[0];
}

// Pure split: groups share the invoice total pro-rata by line value;
// the last group takes the rounding remainder so the split sum is
// the invoice total to the paisa. Deterministic — reprint identical.
function warrantySplit(invoice, items, settings = {}) {
  const total = r2(invoice.total);
  const groups = new Map();
  for (const it of items) {
    const key = it.warranty_group || 'No Warranty';
    if (!groups.has(key)) {
      groups.set(key, {
        group: key, months: n(it.warranty_months),
        terms: it.warranty_terms || settings.warranty_terms_text || '',
        items: [], line_value: 0,
      });
    }
    const g = groups.get(key);
    g.items.push({
      product_id: it.product_id, product_name: it.product_name,
      quantity: r3(it.quantity), price: r2(it.price),
      sub_total: r2(it.sub_total), batch_number: it.batch_number || null,
      warranty_serial: it.warranty_serial || null,
    });
    g.line_value = r2(g.line_value + n(it.sub_total));
    if (n(it.warranty_months) > g.months) g.months = n(it.warranty_months);
    if (!g.terms && it.warranty_terms) g.terms = it.warranty_terms;
  }
  const list = [...groups.values()];
  const lineSum = r2(list.reduce((s2, g) => s2 + g.line_value, 0));
  let allocated = 0;
  list.forEach((g, i) => {
    if (i === list.length - 1) g.group_total = r2(total - allocated);
    else {
      g.group_total = lineSum > 0 ? r2(total * g.line_value / lineSum) : 0;
      allocated = r2(allocated + g.group_total);
    }
  });
  const splitSum = r2(list.reduce((s2, g) => s2 + g.group_total, 0));
  return {
    invoice_id: invoice.id, posted_number: invoice.posted_number,
    date: dateOnly(invoice.date), customer_name: invoice.customer_name || null,
    invoice_total: total, groups: list,
    split_sum: splitSum,
    // An invoice with no lines cannot split (full-test C-4): say so
    // plainly instead of a silent split_sum != invoice_total. No
    // fake group is invented to force the sum.
    empty: list.length === 0,
    warning: list.length === 0 && total !== 0
      ? 'This invoice has no lines, so there is nothing to split. '
        + 'The invoice total is not covered by any warranty copy.'
      : null,
    reconciles: splitSum === total,
  };
}
async function warrantySplitForInvoice(conn, invoiceId) {
  const id = cleanId(invoiceId);
  if (!id || Number.isNaN(id)) vfail('invoice_id', 'Choose an invoice.');
  const [inv] = await conn.query(
    `SELECT si.*, c.name AS customer_name FROM sale_invoices si
       LEFT JOIN customers c ON c.id = si.customer_id
      WHERE si.id = ? LIMIT 1`, [id]);
  if (!inv.length) vfail('invoice_id', 'That invoice was not found.');
  const [items] = await conn.query(
    `SELECT sii.*, p.name AS product_name, p.warranty_group,
            p.warranty_months, p.warranty_terms
       FROM sale_invoice_items sii
       LEFT JOIN products p ON p.id = sii.product_id
      WHERE sii.sale_invoice_id = ? ORDER BY sii.id`, [id]);
  const s = modules814Settings(await settingsRow(conn));
  return { ...warrantySplit(inv[0], items, s), enabled: s.warranty_split_enabled };
}
function warrantyPrintHtml(split, { paper = 'a4', print = false, setting = {} } = {}) {
  const L = printLayout(paper, setting);
  const p = { ...L.p, fontPx: L.fontPx };
  const copies = split.groups.map((g) => `
<section class="copy">
<h2>Warranty Copy — ${escHtml(g.group)}${g.months ? ` (${g.months} months)` : ''}</h2>
<p class="sub">Invoice ${escHtml(split.posted_number || split.invoice_id)} · ${escHtml(split.date || '')}
${split.customer_name ? ` · ${escHtml(split.customer_name)}` : ''}</p>
<table><thead><tr><th>Product</th><th>Qty</th><th>Rate</th><th>Amount</th><th>Serial</th></tr></thead>
<tbody>${g.items.map((it) => `<tr><td>${escHtml(it.product_name || '')}</td>
<td class="num">${fmtQty(it.quantity)}</td><td class="num">${fmtMoney(it.price)}</td>
<td class="num">${fmtMoney(it.sub_total)}</td><td>${escHtml(it.warranty_serial || '—')}</td></tr>`).join('')}
</tbody><tfoot><tr><td colspan="3">Group Total</td>
<td class="num">${fmtMoney(g.group_total)}</td><td></td></tr></tfoot></table>
${g.terms ? `<p class="terms">${escHtml(g.terms)}</p>` : ''}
</section>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="karobar-print-config" content="${L.meta}">
<title>Warranty Split ${escHtml(split.posted_number || '')}</title>
<style>
${L.pageCss}
* { box-sizing: border-box; }
body { font-family: Arial, sans-serif; color: #111; margin: 0 0 0 ${L.leftMm}mm;
  width: ${L.contentMm}mm; max-width: ${L.contentMm}mm; font-size: ${p.fontPx}px; }
.copy { border: 1px dashed #164e63; padding: 8px; margin-bottom: 10px;
  page-break-inside: avoid; }
h2 { font-size: ${p.fontPx + 3}px; margin: 0 0 2px; }
.sub { color: #444; margin: 0 0 6px; }
table { border-collapse: collapse; width: 100%; table-layout: fixed; }
th { background: #164e63; color: #fff; padding: 4px 3px; text-align: left;
  word-break: break-word; }
td { border-bottom: 1px solid #ccc; padding: 3px; word-break: break-word; }
td.num { text-align: right; }
tfoot td { font-weight: 800; border-top: 2px solid #164e63; }
.terms { color: #333; }
.grand { font-weight: 800; font-size: ${p.fontPx + 2}px; }
@media print { button { display: none; } }
</style></head><body data-paper="${L.key}" data-printable-mm="${L.contentMm}">
${split.warning ? `<p class="terms"><strong>${escHtml(split.warning)}</strong></p>` : ''}
${copies}
<p class="grand">Invoice Total: Rs ${fmtMoney(split.invoice_total)} ·
Split Sum: Rs ${fmtMoney(split.split_sum)}</p>
${print ? '<script>window.addEventListener("load",()=>setTimeout(()=>window.print(),150));</script>' : ''}
</body></html>`;
}

// ================= Module 11: Cheque Register =================
// Money truth lives in `payments`: receiving/issuing records a
// cheque payment (pending, allocations oldest-first unless given),
// deposit/clear/bounce go through updateChequeStatus — clear posts
// the bank exactly once (idempotent), bounce reverses the payment
// so allocations unwind and the party due comes back exactly.
async function partyName(conn, partyType, partyId) {
  const table = partyType === 'customer' ? 'customers' : 'suppliers';
  const [rows] = await conn.query(
    `SELECT id, name FROM ${table} WHERE id = ? LIMIT 1`, [partyId]);
  return rows[0] || null;
}
async function oldestAllocations(conn, partyType, partyId, amount) {
  const isCust = partyType === 'customer';
  const [rows] = await conn.query(
    isCust
      ? `SELECT id, total - COALESCE(total_receive,0) due FROM sale_invoices
          WHERE customer_id = ? AND COALESCE(status,'') <> 'reversed'
            AND total - COALESCE(total_receive,0) > 0.001
          ORDER BY date ASC, id ASC`
      : `SELECT id, total_amount - COALESCE(total_paid,0) due FROM purchase_invoices
          WHERE supplier_id = ? AND COALESCE(status,'') <> 'reversed'
            AND total_amount - COALESCE(total_paid,0) > 0.001
          ORDER BY posted_date ASC, id ASC`, [partyId]);
  let left = r2(amount); const allocs = [];
  for (const row of rows) {
    if (left <= 0.001) break;
    const take = r2(Math.min(left, n(row.due)));
    if (take > 0) { allocs.push({ invoice_id: row.id, amount: take }); left = r2(left - take); }
  }
  return allocs;
}
function shapeCheque(r) {
  return {
    ...r, amount: r2(r.amount), bounce_charge: r2(r.bounce_charge),
    cheque_date: dateOnly(r.cheque_date),
    due_in_days: r.cheque_date
      ? daysBetween(todayStr(), dateOnly(r.cheque_date)) : null,
  };
}
async function chequeRow(conn, id) {
  const [rows] = await conn.query(
    `SELECT cr.*, CASE WHEN cr.party_type = 'customer' THEN c.name ELSE s.name END
              AS party_name,
            a.name AS deposit_account_name, p.payment_number,
            p.status AS payment_status, p.cheque_status AS payment_cheque_status
       FROM cheque_register cr
       LEFT JOIN customers c ON cr.party_type = 'customer' AND c.id = cr.party_id
       LEFT JOIN suppliers s ON cr.party_type = 'supplier' AND s.id = cr.party_id
       LEFT JOIN accounts a ON a.id = cr.deposit_account_id
       LEFT JOIN payments p ON p.id = cr.payment_id
      WHERE cr.id = ? LIMIT 1`, [id]);
  return rows[0] ? shapeCheque(rows[0]) : null;
}
async function createCheque(conn, data, user, { openingBatchId = null } = {}) {
  if (data.direction !== undefined && data.direction !== null && data.direction !== ''
    && !['issued', 'received'].includes(String(data.direction))) {
    vfail('direction', 'Direction must be received or issued.');
  }
  const direction = data.direction === 'issued' ? 'issued' : 'received';
  const partyType = direction === 'issued' ? 'supplier' : 'customer';
  if (data.party_type && data.party_type !== partyType) {
    vfail('party_type', direction === 'issued'
      ? 'An issued cheque is paid to a supplier.'
      : 'A received cheque comes from a customer.');
  }
  const partyId = cleanId(data.party_id ?? data.customer_id ?? data.supplier_id);
  if (!partyId || Number.isNaN(partyId)) vfail('party_id', 'Choose the party.');
  const party = await partyName(conn, partyType, partyId);
  if (!party) vfail('party_id', `That ${partyType} was not found.`);
  const chequeNumber = cleanStr(data.cheque_number, 100);
  if (!chequeNumber) vfail('cheque_number', 'Enter the cheque number.');
  const bankName = cleanStr(data.bank_name, 255);
  if (!bankName) vfail('bank_name', 'Enter the bank name on the cheque.');
  const amount = r2(data.amount);
  if (!(amount > 0)) vfail('amount', 'Cheque amount must be more than zero.');
  const chequeDate = cleanDate(data.cheque_date);
  if (!chequeDate) vfail('cheque_date', 'Enter a correct cheque date.');
  const [dup] = await conn.query(
    `SELECT id FROM cheque_register
      WHERE party_type = ? AND party_id = ? AND cheque_number = ?
        AND COALESCE(bank_name,'') = COALESCE(?, '')
        AND status NOT IN ('bounced') LIMIT 1`,
    [partyType, partyId, chequeNumber, bankName]);
  if (dup.length) {
    vfail('cheque_number',
      'This cheque is already in the register for this party and bank.');
  }
  const allocations = Array.isArray(data.allocations) && data.allocations.length
    ? data.allocations
    : (data.allocate === false ? []
      : await oldestAllocations(conn, partyType, partyId, amount));
  const payment = await paymentsSvc.recordPayment(conn, partyType, partyId, {
    amount, payment_method: 'cheque', cheque_number: chequeNumber,
    bank_name: bankName, cheque_date: chequeDate, cheque_status: 'pending',
    payment_date: (() => {
      const raw = data.received_date || data.date;
      if (!raw) return todayStr();
      const d = cleanDate(raw);
      if (!d) vfail('received_date', 'Enter a correct received date.');
      return d;
    })(),
    allocations, notes: cleanStr(data.notes, 1000),
    idempotency_key: data.idempotency_key || null,
  }, user);
  const [ins] = await conn.query(
    `INSERT INTO cheque_register
       (direction, party_type, party_id, payment_id, cheque_number, bank_name,
        cheque_date, amount, status, notes, opening_batch_id, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?, ?)`,
    [direction, partyType, partyId, payment.id, chequeNumber, bankName,
      chequeDate, amount, cleanStr(data.notes, 1000), openingBatchId,
      user ? user.id : null]);
  await audit(conn, 'cheques', direction === 'issued' ? 'issue' : 'receive',
    'cheque', ins.insertId,
    { party_type: partyType, party_id: partyId, amount, cheque_number: chequeNumber },
    user);
  return chequeRow(conn, ins.insertId);
}
async function transitionCheque(conn, id, action, data, user) {
  const [rows] = await conn.query(
    'SELECT * FROM cheque_register WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) vfail('id', 'That cheque was not found.');
  const cheque = rows[0];
  const [payRows] = await conn.query(
    'SELECT * FROM payments WHERE id = ? LIMIT 1', [cheque.payment_id]);
  const payment = payRows[0];
  if (!payment) vfail('id', 'The payment behind this cheque is missing.');
  if (action === 'deposit') {
    if (!['received'].includes(cheque.status)) {
      vfail('status', `A ${cheque.status} cheque cannot be deposited.`);
    }
    const accountId = cleanId(data.account_id ?? data.deposit_account_id);
    if (!accountId || Number.isNaN(accountId)) {
      vfail('account_id', 'Choose the bank account for deposit.');
    }
    const [acc] = await conn.query(
      'SELECT id, name, type, is_active FROM accounts WHERE id = ? LIMIT 1', [accountId]);
    if (!acc.length) vfail('account_id', 'That bank account was not found.');
    if (acc[0].type !== 'bank' || !Number(acc[0].is_active)) {
      vfail('account_id', 'A cheque can only be deposited into an active bank account.');
    }
    await paymentsSvc.updateChequeStatus(conn, payment, 'deposited', accountId, null, user);
    await conn.query(
      `UPDATE cheque_register SET status = 'deposited', deposit_account_id = ?,
         deposited_at = ? WHERE id = ?`,
      [accountId, nowStamp(), id]);
  } else if (action === 'clear') {
    if (cheque.status === 'bounced') vfail('status', 'A bounced cheque cannot clear.');
    if (cheque.status === 'cleared') {
      // No double clear: bank already posted exactly once.
      return { ...await chequeRow(conn, id), already_cleared: true };
    }
    const accountId = cleanId(data.account_id ?? data.deposit_account_id)
      || cheque.deposit_account_id;
    if (!accountId) vfail('account_id', 'Deposit the cheque in a bank first, or choose the bank account.');
    const [clearAcc] = await conn.query(
      'SELECT id, type, is_active FROM accounts WHERE id = ? LIMIT 1', [accountId]);
    if (!clearAcc.length || clearAcc[0].type !== 'bank' || !Number(clearAcc[0].is_active)) {
      vfail('account_id', 'A cheque can only clear into an active bank account.');
    }
    await paymentsSvc.updateChequeStatus(conn, payment, 'cleared', accountId, null, user);
    await conn.query(
      `UPDATE cheque_register SET status = 'cleared', deposit_account_id = ?,
         cleared_at = ? WHERE id = ?`, [accountId, nowStamp(), id]);
  } else if (action === 'bounce') {
    if (cheque.status === 'bounced') {
      return { ...await chequeRow(conn, id), already_bounced: true };
    }
    const reason = cleanStr(data.reason, 500) || 'Cheque bounced / dishonoured';
    await paymentsSvc.updateChequeStatus(conn, payment, 'bounced', null, reason, user);
    const s = modules814Settings(await settingsRow(conn));
    const charge = data.bounce_charge !== undefined
      ? r2(Math.max(0, n(data.bounce_charge))) : s.cheque_bounce_charge;
    let chargeLedgerId = null;
    if (charge > 0 && cheque.party_type === 'customer') {
      // Bounce charge owed by the customer: manual ledger debit
      // (negative credit), exact and visible on the statement.
      const [ins] = await conn.query(
        `INSERT INTO customer_ledgers
           (customer_id, entry_date, entry_type, is_manual, credited_amount,
            payment_ref, payment_id, description, created_by)
         VALUES (?, ?, 'manual', 1, ?, ?, ?, ?, ?)`,
        [cheque.party_id, todayStr(), -charge,
          `CHQ-${cheque.cheque_number}`, cheque.payment_id,
          `Cheque bounce charge ${cheque.cheque_number} (${cheque.bank_name || ''})`.slice(0, 255),
          user ? user.id : null]);
      chargeLedgerId = ins.insertId;
    }
    await conn.query(
      `UPDATE cheque_register SET status = 'bounced', bounced_at = ?,
         bounce_reason = ?, bounce_charge = ?, charge_ledger_id = ?
       WHERE id = ?`, [nowStamp(), reason, charge, chargeLedgerId, id]);
  } else {
    vfail('action', 'Unknown cheque action.');
  }
  await audit(conn, 'cheques', action, 'cheque', id,
    { amount: r2(cheque.amount), cheque_number: cheque.cheque_number }, user);
  return chequeRow(conn, id);
}
async function listCheques(conn, { status = null, direction = null, from = null, to = null } = {}) {
  if (status && !['received', 'deposited', 'cleared', 'bounced'].includes(String(status))) {
    vfail('status', 'Unknown cheque status.');
  }
  if (direction && !['received', 'issued'].includes(String(direction))) {
    vfail('direction', 'Direction must be received or issued.');
  }
  if (from && !cleanDate(from)) vfail('from', 'Enter a correct from date.');
  if (to && !cleanDate(to)) vfail('to', 'Enter a correct to date.');
  const where = []; const params = [];
  if (status) { where.push('cr.status = ?'); params.push(status); }
  if (direction) { where.push('cr.direction = ?'); params.push(direction); }
  if (from) { where.push('cr.cheque_date >= ?'); params.push(cleanDate(from)); }
  if (to) { where.push('cr.cheque_date <= ?'); params.push(cleanDate(to)); }
  const [rows] = await conn.query(
    `SELECT cr.*, CASE WHEN cr.party_type = 'customer' THEN c.name ELSE s.name END
              AS party_name,
            a.name AS deposit_account_name, p.payment_number
       FROM cheque_register cr
       LEFT JOIN customers c ON cr.party_type = 'customer' AND c.id = cr.party_id
       LEFT JOIN suppliers s ON cr.party_type = 'supplier' AND s.id = cr.party_id
       LEFT JOIN accounts a ON a.id = cr.deposit_account_id
       LEFT JOIN payments p ON p.id = cr.payment_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY cr.cheque_date ASC, cr.id ASC LIMIT 1000`, params);
  const s = modules814Settings(await settingsRow(conn));
  const shaped = rows.map(shapeCheque);
  const open = shaped.filter((c) => ['received', 'deposited'].includes(c.status));
  const alerts = open.filter((c) => c.due_in_days !== null
    && c.due_in_days <= s.cheque_due_alert_days);
  const aging = { overdue: 0, due_0_7: 0, due_8_30: 0, due_over_30: 0,
    overdue_amount: 0, open_amount: r2(open.reduce((x, c) => x + c.amount, 0)) };
  for (const c of open) {
    if (c.due_in_days === null) continue;
    if (c.due_in_days < 0) { aging.overdue += 1; aging.overdue_amount = r2(aging.overdue_amount + c.amount); }
    else if (c.due_in_days <= 7) aging.due_0_7 += 1;
    else if (c.due_in_days <= 30) aging.due_8_30 += 1;
    else aging.due_over_30 += 1;
  }
  const totals = {};
  for (const st of ['received', 'deposited', 'cleared', 'bounced']) {
    const list = shaped.filter((c) => c.status === st);
    totals[st] = { count: list.length, amount: r2(list.reduce((x, c) => x + c.amount, 0)) };
  }
  return { cheques: shaped, alerts, aging, totals,
    alert_days: s.cheque_due_alert_days, bounce_charge: s.cheque_bounce_charge };
}
function depositSlipHtml(list, accountName, print = false, setting = {}) {
  const total = r2(list.reduce((s2, c) => s2 + c.amount, 0));
  const L = printLayout('a4', setting);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="karobar-print-config" content="${L.meta}">
<title>Bank Deposit Slip</title><style>
${L.pageCss}
body { font-family: Arial, sans-serif; color: #111; width: ${L.contentMm}mm; max-width: ${L.contentMm}mm; margin: 0 0 0 ${L.leftMm}mm; font-size: ${L.fontPx}px; }
table { border-collapse: collapse; width: 100%; table-layout: fixed; }
th { background: #164e63; color: #fff; padding: 5px; text-align: left; }
td { border-bottom: 1px solid #ccc; padding: 4px; word-break: break-word; }
td.num { text-align: right; } tfoot td { font-weight: 800; border-top: 2px solid #164e63; }
@media print { button { display: none; } }
</style></head><body>
<h1>Bank Deposit Slip</h1>
<p>Account: ${escHtml(accountName || '')} · Date: ${todayStr()} · Cheques: ${list.length}</p>
<table><thead><tr><th>Cheque No</th><th>Bank</th><th>Party</th><th>Cheque Date</th><th>Amount</th></tr></thead>
<tbody>${list.map((c) => `<tr><td>${escHtml(c.cheque_number)}</td><td>${escHtml(c.bank_name || '')}</td>
<td>${escHtml(c.party_name || '')}</td><td>${escHtml(c.cheque_date || '')}</td>
<td class="num">${fmtMoney(c.amount)}</td></tr>`).join('')}</tbody>
<tfoot><tr><td colspan="4">Total</td><td class="num">${fmtMoney(total)}</td></tr></tfoot></table>
${print ? '<script>window.addEventListener("load",()=>setTimeout(()=>window.print(),150));</script>' : ''}
</body></html>`;
}

// ================= Module 12: Samples Register =================
// Sample stock lives in its own table: receiving/issuing samples
// never touches products.quantity, batches, or stock value.
async function receiveSample(conn, data, user, { openingBatchId = null } = {}) {
  const pid = cleanId(data.product_id);
  if (!pid || Number.isNaN(pid)) vfail('product_id', 'Choose a product.');
  const [p] = await conn.query(
    'SELECT id, name, brand_id FROM products WHERE id = ? LIMIT 1', [pid]);
  if (!p.length) vfail('product_id', 'That product was not found.');
  const qty = r3(data.qty ?? data.quantity);
  if (!(qty > 0)) vfail('qty', 'Sample quantity must be more than zero.');
  const expiry = data.expiry_date ? cleanDate(data.expiry_date) : null;
  if (data.expiry_date && !expiry) vfail('expiry_date', 'Enter a correct expiry date.');
  let companyId = cleanId(data.company_id);
  if (!companyId && p[0].brand_id) {
    const [link] = await conn.query(
      'SELECT company_id FROM distribution_company_brands WHERE brand_id = ? LIMIT 1',
      [p[0].brand_id]).catch(() => [[]]);
    companyId = link[0]?.company_id || null;
  }
  const [ins] = await conn.query(
    `INSERT INTO sample_stock
       (product_id, company_id, batch_number, expiry_date, qty_received,
        qty_on_hand, received_date, source, notes, opening_batch_id, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [pid, companyId, cleanStr(data.batch_number, 100), expiry, qty, qty,
      cleanDate(data.received_date) || todayStr(), cleanStr(data.source, 255),
      cleanStr(data.notes, 1000), openingBatchId, user ? user.id : null]);
  await audit(conn, 'samples', 'receive', 'sample_stock', ins.insertId,
    { product_id: pid, qty, batch: data.batch_number || null }, user);
  return sampleStockRow(conn, ins.insertId);
}
async function sampleStockRow(conn, id) {
  const [rows] = await conn.query(
    `SELECT ss.*, p.name AS product_name, p.product_code,
            c.name AS company_name
       FROM sample_stock ss
       LEFT JOIN products p ON p.id = ss.product_id
       LEFT JOIN distribution_companies c ON c.id = ss.company_id
      WHERE ss.id = ? LIMIT 1`, [id]);
  return rows[0] || null;
}
// FEFO issue: earliest expiry first, expired stock skipped unless
// explicitly allowed. Deducts sample_stock only, exactly once per
// visit sample line (unique visit_sample_id).
async function issueSample(conn, data, user) {
  const pid = cleanId(data.product_id);
  if (!pid || Number.isNaN(pid)) vfail('product_id', 'Choose a product.');
  const qty = r3(data.qty ?? data.quantity);
  if (!(qty > 0)) vfail('qty', 'Issue quantity must be more than zero.');
  const doctorId = cleanId(data.doctor_id);
  const repId = cleanId(data.med_rep_id);
  if (doctorId && Number.isNaN(doctorId)) vfail('doctor_id', 'Choose a doctor.');
  if (repId && Number.isNaN(repId)) vfail('med_rep_id', 'Choose a med rep.');
  const visitSampleId = cleanId(data.visit_sample_id);
  if (visitSampleId) {
    const [ex] = await conn.query(
      'SELECT id FROM sample_issues WHERE visit_sample_id = ? LIMIT 1',
      [visitSampleId]);
    if (ex.length) return { already_issued: true, issues: [] };
  }
  const today = cleanDate(data.issue_date) || todayStr();
  const [stock] = await conn.query(
    `SELECT * FROM sample_stock
      WHERE product_id = ? AND qty_on_hand > 0
      ORDER BY (expiry_date IS NULL) ASC, expiry_date ASC, id ASC FOR UPDATE`,
    [pid]);
  const usable = stock.filter((s2) => data.allow_expired
    || !s2.expiry_date || dateOnly(s2.expiry_date) >= today);
  const available = r3(usable.reduce((s2, x) => s2 + n(x.qty_on_hand), 0));
  if (available < qty - 0.0005) {
    vfail('qty',
      `Only ${fmtQty(available)} sample units are in hand for this product (expired stock is not issued).`);
  }
  let left = qty; const issues = [];
  for (const row of usable) {
    if (left <= 0.0005) break;
    const take = r3(Math.min(left, n(row.qty_on_hand)));
    if (take <= 0) continue;
    // eslint-disable-next-line no-await-in-loop
    await conn.query(
      'UPDATE sample_stock SET qty_on_hand = ? WHERE id = ?',
      [r3(n(row.qty_on_hand) - take), row.id]);
    // eslint-disable-next-line no-await-in-loop
    const [ins] = await conn.query(
      `INSERT INTO sample_issues
         (sample_stock_id, product_id, doctor_id, med_rep_id, visit_id,
          visit_sample_id, qty, issue_date, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, pid, doctorId, repId, cleanId(data.visit_id),
        // Unique key: only the first FEFO slice carries the visit link.
        issues.length === 0 ? visitSampleId : null,
        take, today, cleanStr(data.notes, 1000), user ? user.id : null]);
    issues.push({ id: ins.insertId, sample_stock_id: row.id,
      batch_number: row.batch_number, expiry_date: dateOnly(row.expiry_date),
      qty: take });
    left = r3(left - take);
  }
  await audit(conn, 'samples', 'issue', 'product', pid,
    { qty, doctor_id: doctorId, med_rep_id: repId, visit_id: data.visit_id || null },
    user);
  return { already_issued: false, issues, qty_issued: qty };
}
// Module 3 visit sample lines (recorded-only until now) deduct once.
async function issueVisitSamples(conn, visitId, user) {
  const vid = cleanId(visitId);
  if (!vid || Number.isNaN(vid)) vfail('visit_id', 'Choose a visit.');
  const [visits] = await conn.query(
    'SELECT * FROM distribution_med_visits WHERE id = ? LIMIT 1', [vid])
    .catch(() => [[]]);
  if (!visits.length) vfail('visit_id', 'That visit was not found.');
  const visit = visits[0];
  const [lines] = await conn.query(
    'SELECT * FROM distribution_visit_samples WHERE visit_id = ? ORDER BY id',
    [vid]);
  const results = [];
  for (const line of lines) {
    if (line.status === 'issued') {
      results.push({ visit_sample_id: line.id, status: 'already_issued' });
      continue;
    }
    if (!line.product_id) {
      vfail('visit_id',
        `Sample line "${line.product_name}" has no linked product. Link the product first.`);
    }
    // eslint-disable-next-line no-await-in-loop
    const out = await issueSample(conn, {
      product_id: line.product_id, qty: line.qty,
      doctor_id: visit.doctor_id, med_rep_id: visit.med_rep_id,
      visit_id: vid, visit_sample_id: line.id,
      issue_date: dateOnly(visit.visit_date) || todayStr(),
    }, user);
    // eslint-disable-next-line no-await-in-loop
    await conn.query(
      "UPDATE distribution_visit_samples SET status = 'issued' WHERE id = ?",
      [line.id]);
    results.push({ visit_sample_id: line.id,
      status: out.already_issued ? 'already_issued' : 'issued',
      qty: r3(line.qty) });
  }
  return { visit_id: vid, results };
}
async function samplesOverview(conn, { from = null, to = null } = {}) {
  const s = modules814Settings(await settingsRow(conn));
  const [stock] = await conn.query(
    `SELECT ss.*, p.name AS product_name, p.product_code, c.name AS company_name
       FROM sample_stock ss
       LEFT JOIN products p ON p.id = ss.product_id
       LEFT JOIN distribution_companies c ON c.id = ss.company_id
      ORDER BY (ss.expiry_date IS NULL) ASC, ss.expiry_date ASC, ss.id ASC
      LIMIT 1000`);
  const today = todayStr();
  const shapedStock = stock.map((x) => ({
    ...x, qty_on_hand: r3(x.qty_on_hand), qty_received: r3(x.qty_received),
    expiry_date: dateOnly(x.expiry_date),
    days_to_expiry: x.expiry_date
      ? daysBetween(today, dateOnly(x.expiry_date)) : null,
  }));
  const expiryAlerts = shapedStock.filter((x) => x.qty_on_hand > 0
    && x.days_to_expiry !== null && x.days_to_expiry <= s.samples_expiry_alert_days);
  const where = []; const params = [];
  if (from) { where.push('si.issue_date >= ?'); params.push(cleanDate(from)); }
  if (to) { where.push('si.issue_date <= ?'); params.push(cleanDate(to)); }
  const report = async (label, join, nameExpr) => {
    const [rows] = await conn.query(
      `SELECT ${nameExpr} AS name, SUM(si.qty) qty, COUNT(*) issues
         FROM sample_issues si ${join}
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        GROUP BY name ORDER BY qty DESC`, params);
    return rows.map((x) => ({ group: label, name: x.name || 'Not Set',
      qty: r3(x.qty), issues: n(x.issues) }));
  };
  const byDoctor = await report('Doctor',
    'LEFT JOIN distribution_doctors d ON d.id = si.doctor_id', 'd.name');
  const byRep = await report('Med Rep',
    'LEFT JOIN distribution_med_reps r ON r.id = si.med_rep_id', 'r.name');
  const byCompany = await report('Company',
    `LEFT JOIN sample_stock ss ON ss.id = si.sample_stock_id
     LEFT JOIN distribution_companies c ON c.id = ss.company_id`, 'c.name');
  const [issues] = await conn.query(
    `SELECT si.*, p.name AS product_name, d.name AS doctor_name,
            r.name AS med_rep_name, ss.batch_number, ss.expiry_date
       FROM sample_issues si
       LEFT JOIN products p ON p.id = si.product_id
       LEFT JOIN distribution_doctors d ON d.id = si.doctor_id
       LEFT JOIN distribution_med_reps r ON r.id = si.med_rep_id
       LEFT JOIN sample_stock ss ON ss.id = si.sample_stock_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY si.issue_date DESC, si.id DESC LIMIT 500`, params);
  return {
    stock: shapedStock, expiry_alerts: expiryAlerts,
    alert_days: s.samples_expiry_alert_days,
    on_hand_total: r3(shapedStock.reduce((x, y) => x + y.qty_on_hand, 0)),
    reports: { by_doctor: byDoctor, by_rep: byRep, by_company: byCompany },
    issues: issues.map((x) => ({ ...x, qty: r3(x.qty),
      issue_date: dateOnly(x.issue_date), expiry_date: dateOnly(x.expiry_date) })),
    note: 'Sample stock is separate: it is never sale stock and carries no stock value.',
  };
}

// ================= Module 13: Shift Sales =================
// Cash equation (credit excluded): expected = opening float
//   + cash received on this shift's invoices (total_receive where
//     payment_method = cash; the credit part total-total_receive
//     never enters)
//   + cash customer payments taken by this user while open
//   - cash supplier payments by this user while open
//   - cash expenses by this user while open (when the table exists).
async function shiftFigures(conn, shift) {
  const opened = shift.opened_at ? String(shift.opened_at).slice(0, 19) : null;
  const closed = shift.closed_at ? String(shift.closed_at).slice(0, 19) : nowStamp();
  const [inv] = await conn.query(
    `SELECT COUNT(*) bills, COALESCE(SUM(total),0) sales_total,
            COALESCE(SUM(total_receive),0) received_total,
            COALESCE(SUM(CASE WHEN payment_method = 'cash'
                         THEN total_receive ELSE 0 END),0)
              - COALESCE((SELECT SUM(pa.amount) FROM payment_allocations pa
                            JOIN payments pp ON pp.id = pa.payment_id
                            JOIN sale_invoices si2 ON si2.id = pa.invoice_id
                           WHERE pa.invoice_type = 'sale_invoice'
                             AND si2.shift_id = ? AND pp.status = 'posted'),0)
              AS cash_received,
            COALESCE(SUM(total - total_receive),0) credit_due,
            COALESCE((SELECT SUM(pa.amount) FROM payment_allocations pa
                        JOIN payments pp ON pp.id = pa.payment_id
                        JOIN sale_invoices si3 ON si3.id = pa.invoice_id
                       WHERE pa.invoice_type = 'sale_invoice'
                         AND si3.shift_id = ? AND pp.status = 'posted'),0)
              AS allocations_total
       FROM sale_invoices
      WHERE shift_id = ? AND COALESCE(status,'') <> 'reversed'`, [shift.id, shift.id, shift.id])
    .catch(() => [[{ bills: 0, sales_total: 0, received_total: 0,
      cash_received: 0, credit_due: 0 }]]);
  const paySum = async (partyType) => {
    const [rows] = await conn.query(
      `SELECT COALESCE(SUM(amount),0) v FROM payments
        WHERE party_type = ? AND status = 'posted'
          AND payment_method = 'cash' AND created_by_id = ?
          AND created_at >= ? AND created_at <= ?`,
      [partyType, shift.user_id, opened, closed]).catch(() => [[{ v: 0 }]]);
    return r2(rows[0]?.v);
  };
  const recoveryCash = await paySum('customer');
  const supplierCash = await paySum('supplier');
  let expenseCash = 0;
  try {
    const [rows] = await conn.query(
      `SELECT COALESCE(SUM(amount),0) v FROM expenses
        WHERE payment_method = 'cash' AND user_id = ?
          AND created_at >= ? AND created_at <= ?`,
      [shift.user_id, opened, closed]);
    expenseCash = r2(rows[0]?.v);
  } catch (_) { /* expenses shape differs; equation states its parts */ }
  const expected = r2(n(shift.opening_float) + n(inv[0].cash_received)
    + recoveryCash - supplierCash - expenseCash);
  return {
    bills: n(inv[0].bills), sales_total: r2(inv[0].sales_total),
    received_total: r2(inv[0].received_total),
    cash_received: r2(inv[0].cash_received),
    credit_due: r2(n(inv[0].sales_total) - n(inv[0].cash_received)
      - (n(inv[0].received_total) - n(inv[0].cash_received)
         - n(inv[0].allocations_total || 0))),
    recovery_cash: recoveryCash, supplier_cash: supplierCash,
    expense_cash: expenseCash, opening_float: r2(shift.opening_float),
    expected_cash: expected,
  };
}
function shapeShift(r, figures = null) {
  return {
    ...r, opening_float: r2(r.opening_float),
    expected_cash: r.expected_cash === null ? null : r2(r.expected_cash),
    counted_cash: r.counted_cash === null ? null : r2(r.counted_cash),
    variance: r.variance === null ? null : r2(r.variance),
    ...(figures ? { figures } : {}),
  };
}
async function openShift(conn, data, user) {
  const userId = cleanId(data.user_id) || (user ? user.id : null);
  if (!userId) vfail('user_id', 'Choose the counter user.');
  const [open] = await conn.query(
    "SELECT id FROM shifts WHERE user_id = ? AND status = 'open' LIMIT 1",
    [userId]);
  if (open.length) vfail('user_id', 'This user already has an open shift. Close it first.');
  const float = r2(Math.max(0, n(data.opening_float ?? data.float)));
  const [ins] = await conn.query(
    `INSERT INTO shifts (user_id, shift_name, opened_at, opening_float, status, notes)
     VALUES (?, ?, ?, ?, 'open', ?)`,
    [userId, cleanStr(data.shift_name, 100) || 'Counter Shift', nowStamp(),
      float, cleanStr(data.notes, 1000)]);
  await audit(conn, 'shifts', 'open', 'shift', ins.insertId,
    { user_id: userId, opening_float: float }, user);
  const [rows] = await conn.query('SELECT * FROM shifts WHERE id = ? LIMIT 1',
    [ins.insertId]);
  return shapeShift(rows[0], await shiftFigures(conn, rows[0]));
}
async function closeShift(conn, id, data, user) {
  const [rows] = await conn.query('SELECT * FROM shifts WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) vfail('id', 'That shift was not found.');
  const shift = rows[0];
  if (shift.status !== 'open') vfail('status', 'This shift is already closed.');
  const counted = r2(data.counted_cash);
  if (data.counted_cash === undefined || !(counted >= 0)) {
    vfail('counted_cash', 'Enter the counted cash.');
  }
  const closedAt = nowStamp();
  const figures = await shiftFigures(conn, { ...shift, closed_at: closedAt });
  const variance = r2(counted - figures.expected_cash);
  const s = modules814Settings(await settingsRow(conn));
  const needsApproval = variance !== 0 && s.shift_variance_approval_required;
  const status = needsApproval ? 'closed_pending_approval' : 'closed';
  await conn.query(
    `UPDATE shifts SET closed_at = ?, expected_cash = ?, counted_cash = ?,
       variance = ?, status = ?, notes = COALESCE(?, notes) WHERE id = ?`,
    [closedAt, figures.expected_cash, counted, variance, status,
      cleanStr(data.notes, 1000), id]);
  await audit(conn, 'shifts', 'close', 'shift', id,
    { expected: figures.expected_cash, counted, variance, status }, user);
  const [after] = await conn.query('SELECT * FROM shifts WHERE id = ? LIMIT 1', [id]);
  return shapeShift(after[0], figures);
}
// Variance journal posts ONLY on approval, exactly once.
async function approveShift(conn, id, data, user) {
  const [rows] = await conn.query('SELECT * FROM shifts WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) vfail('id', 'That shift was not found.');
  const shift = rows[0];
  if (shift.status === 'approved') {
    return { ...shapeShift(shift), already_approved: true };
  }
  if (!['closed', 'closed_pending_approval'].includes(shift.status)) {
    vfail('status', 'Close the shift before approving its variance.');
  }
  const variance = r2(shift.variance);
  let journalId = shift.journal_entry_id || null;
  if (variance !== 0 && !journalId) {
    const [coa] = await conn.query(
      `SELECT id, code FROM chart_of_accounts
        WHERE code IN ('1010','5450') OR system_key IN ('cash_and_banks','cash_short_over')`);
    const cash = coa.find((c) => String(c.code) === '1010');
    const shortOver = coa.find((c) => String(c.code) === '5450');
    if (!cash || !shortOver) {
      vfail('journal', 'Cash chart accounts (1010 / 5450) are missing; variance cannot post.');
    }
    const amount = Math.abs(variance);
    const [count] = await conn.query(
      'SELECT COUNT(*) c FROM journal_entries').catch(() => [[{ c: 0 }]]);
    const entryNumber = `SHF-${String(n(count[0].c) + 1).padStart(5, '0')}`;
    const [ins] = await conn.query(
      `INSERT INTO journal_entries
         (entry_number, entry_date, reference_type, reference_number,
          account_id, description, total_debit, total_credit, status, created_by)
       VALUES (?, ?, 'shift_variance', ?, NULL, ?, ?, ?, 'posted', ?)`,
      [entryNumber, todayStr(), String(id),
        `Shift #${id} cash ${variance < 0 ? 'short' : 'over'} Rs ${fmtMoney(amount)} (approved)`,
        amount, amount, user ? user.id : null]);
    journalId = ins.insertId;
    const lines = variance < 0
      ? [[shortOver.id, amount, 0], [cash.id, 0, amount]]
      : [[cash.id, amount, 0], [shortOver.id, 0, amount]];
    for (const [coaId, debit, credit] of lines) {
      // eslint-disable-next-line no-await-in-loop
      await conn.query(
        `INSERT INTO journal_entry_lines
           (journal_entry_id, chart_of_account_id, description, debit, credit)
         VALUES (?, ?, ?, ?, ?)`,
        [journalId, coaId, `Shift #${id} variance`, debit, credit]);
    }
  }
  await conn.query(
    `UPDATE shifts SET status = 'approved', approved_by = ?, approved_at = ?,
       journal_entry_id = ? WHERE id = ?`,
    [user ? user.id : null, nowStamp(), journalId, id]);
  await audit(conn, 'shifts', 'approve_variance', 'shift', id,
    { variance, journal_entry_id: journalId }, user);
  const [after] = await conn.query('SELECT * FROM shifts WHERE id = ? LIMIT 1', [id]);
  return shapeShift(after[0], await shiftFigures(conn, after[0]));
}
async function listShifts(conn, { from = null, to = null, userId = null } = {}) {
  const where = []; const params = [];
  if (from) { where.push('DATE(sh.opened_at) >= ?'); params.push(cleanDate(from)); }
  if (to) { where.push('DATE(sh.opened_at) <= ?'); params.push(cleanDate(to)); }
  if (userId) { where.push('sh.user_id = ?'); params.push(userId); }
  const [rows] = await conn.query(
    `SELECT sh.*, u.name AS user_name FROM shifts sh
       LEFT JOIN users u ON u.id = sh.user_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY sh.id DESC LIMIT 500`, params);
  const shifts = [];
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop
    shifts.push(shapeShift(row, await shiftFigures(conn, row)));
  }
  const byUser = new Map();
  for (const sh of shifts) {
    const key = sh.user_name || `User ${sh.user_id}`;
    if (!byUser.has(key)) {
      byUser.set(key, { user: key, shifts: 0, bills: 0, sales_total: 0,
        cash_received: 0, credit_due: 0, variance: 0 });
    }
    const u = byUser.get(key);
    u.shifts += 1; u.bills += sh.figures.bills;
    u.sales_total = r2(u.sales_total + sh.figures.sales_total);
    u.cash_received = r2(u.cash_received + sh.figures.cash_received);
    u.credit_due = r2(u.credit_due + sh.figures.credit_due);
    u.variance = r2(u.variance + n(sh.variance));
  }
  const s = modules814Settings(await settingsRow(conn));
  return { shifts, by_user: [...byUser.values()],
    require_mode: s.shift_require_mode,
    equation: 'Expected cash = opening float + cash received on shift bills '
      + '+ cash recovery - cash supplier payments - cash expenses. '
      + 'Credit (unpaid part of bills) is excluded.' };
}
function shiftZReportHtml(shift, print = false, setting = {}) {
  const f = shift.figures || {};
  const L = printLayout('thermal80', setting);
  const line = (label, value) => `<tr><td>${escHtml(label)}</td>
    <td class="num">${typeof value === 'number' ? fmtMoney(value) : escHtml(value ?? '')}</td></tr>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="karobar-print-config" content="${L.meta}">
<title>Shift Z-Report #${shift.id}</title><style>
${L.pageCss}
body { font-family: Arial, sans-serif; color: #111; width: ${L.contentMm}mm; max-width: ${L.contentMm}mm; margin: 0 0 0 ${L.leftMm}mm;
  font-size: ${Math.max(8, Math.round(12 * L.geometry.fontScale / 100))}px; }
table { border-collapse: collapse; width: 100%; table-layout: fixed; }
td { border-bottom: 1px solid #ccc; padding: 4px 2px; word-break: break-word; }
td.num { text-align: right; } .total td { font-weight: 800; }
@media print { button { display: none; } }
</style></head><body data-paper="thermal80" data-printable-mm="${L.contentMm}">
<h1>Shift Z-Report #${shift.id}</h1>
<p>${escHtml(shift.shift_name || '')} · ${escHtml(shift.user_name || '')}<br>
Opened ${escHtml(String(shift.opened_at || ''))}<br>
Closed ${escHtml(String(shift.closed_at || '—'))} · Status ${escHtml(shift.status)}</p>
<table>
${line('Bills', String(f.bills ?? 0))}
${line('Sales Total', f.sales_total)}
${line('Cash Received on Bills', f.cash_received)}
${line('Credit Due (excluded from cash)', f.credit_due)}
${line('Cash Recovery', f.recovery_cash)}
${line('Cash Supplier Payments', f.supplier_cash)}
${line('Cash Expenses', f.expense_cash)}
${line('Opening Float', f.opening_float)}
<tr class="total"><td>Expected Cash</td><td class="num">${fmtMoney(shift.expected_cash ?? f.expected_cash)}</td></tr>
${line('Counted Cash', shift.counted_cash)}
<tr class="total"><td>Variance</td><td class="num">${fmtMoney(shift.variance)}</td></tr>
</table>
<p>Credit is excluded from the cash equation. Variance journal posts only after approval.</p>
${print ? '<script>window.addEventListener("load",()=>setTimeout(()=>window.print(),150));</script>' : ''}
</body></html>`;
}

// ================= Module 14: Invoice Book Serials =================
const serialLabel = (prefix, no) => `${prefix || ''}${no}`;
async function createInvoiceBook(conn, data, user) {
  const name = cleanStr(data.book_name || data.name, 160);
  if (!name) vfail('book_name', 'Give the invoice book a name.');
  const from = parseInt(data.serial_from, 10);
  const to = parseInt(data.serial_to, 10);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) {
    vfail('serial_from', 'Enter a correct serial range (from must be on or before to).');
  }
  if (to - from + 1 > 10000) vfail('serial_to', 'One book can hold at most 10,000 serials.');
  const prefix = cleanStr(data.prefix, 32) || '';
  const issuedTo = cleanId(data.issued_to_user_id);
  if (issuedTo && Number.isNaN(issuedTo)) vfail('issued_to_user_id', 'Choose a user.');
  // Duplicate labels across books are blocked before anything writes.
  const labels = [];
  for (let no = from; no <= to; no += 1) labels.push(serialLabel(prefix, no));
  const [dup] = await conn.query(
    `SELECT serial_label FROM invoice_book_serials
      WHERE serial_label IN (${labels.map(() => '?').join(',')}) LIMIT 5`, labels);
  if (dup.length) {
    vfail('serial_from',
      `Serial ${dup.map((d) => d.serial_label).join(', ')} already exists in another book.`);
  }
  const [ins] = await conn.query(
    `INSERT INTO invoice_books
       (book_name, prefix, serial_from, serial_to, issued_to_user_id,
        issued_date, status, notes, created_by)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    [name, prefix || null, from, to, issuedTo,
      cleanDate(data.issued_date) || todayStr(),
      cleanStr(data.notes, 1000), user ? user.id : null]);
  const bookId = ins.insertId;
  for (let no = from; no <= to; no += 1) {
    // eslint-disable-next-line no-await-in-loop
    await conn.query(
      `INSERT INTO invoice_book_serials (book_id, serial_no, serial_label, status)
       VALUES (?, ?, ?, 'unused')`, [bookId, no, serialLabel(prefix, no)]);
  }
  await audit(conn, 'invoice_books', 'create_book', 'invoice_book', bookId,
    { name, from, to, prefix, issued_to: issuedTo }, user);
  return invoiceBookRow(conn, bookId);
}
async function invoiceBookRow(conn, id) {
  const [rows] = await conn.query(
    `SELECT b.*, u.name AS issued_to_name FROM invoice_books b
       LEFT JOIN users u ON u.id = b.issued_to_user_id
      WHERE b.id = ? LIMIT 1`, [id]);
  if (!rows.length) return null;
  const auditData = await serialAudit(conn, id);
  return { ...rows[0], ...auditData.summary };
}
// Gap audit is exact: a serial below the highest used/cancelled
// serial that is still unused is missing; cancelled are retained
// and listed, never reused.
async function serialAudit(conn, bookId = null) {
  const where = bookId ? 'WHERE book_id = ?' : '';
  const [rows] = await conn.query(
    `SELECT * FROM invoice_book_serials ${where}
      ORDER BY book_id ASC, serial_no ASC`, bookId ? [bookId] : []);
  const byBook = new Map();
  for (const r of rows) {
    if (!byBook.has(r.book_id)) byBook.set(r.book_id, []);
    byBook.get(r.book_id).push(r);
  }
  const books = [];
  for (const [bid, list] of byBook) {
    const used = list.filter((x) => x.status === 'used');
    const cancelled = list.filter((x) => x.status === 'cancelled');
    const unused = list.filter((x) => x.status === 'unused');
    const highestTouched = Math.max(0,
      ...used.map((x) => x.serial_no), ...cancelled.map((x) => x.serial_no));
    const missing = unused.filter((x) => x.serial_no < highestTouched);
    books.push({
      book_id: bid, total: list.length,
      used: used.length, cancelled: cancelled.length,
      unused: unused.length, missing: missing.length,
      missing_serials: missing.map((x) => x.serial_label),
      cancelled_serials: cancelled.map((x) => ({
        serial: x.serial_label, reason: x.cancelled_reason || null,
      })),
      used_serials: used.map((x) => ({
        serial: x.serial_label, sale_invoice_id: x.sale_invoice_id,
        invoice_ref: x.invoice_ref || null,
        used_date: dateOnly(x.used_date),
      })),
      next_serial: unused.length ? unused[0].serial_label : null,
    });
  }
  const summary = books.length === 1 ? {
    total_serials: books[0].total, used_count: books[0].used,
    cancelled_count: books[0].cancelled, unused_count: books[0].unused,
    missing_count: books[0].missing, next_serial: books[0].next_serial,
  } : {};
  return { books, summary };
}
async function listInvoiceBooks(conn) {
  const [rows] = await conn.query(
    `SELECT b.*, u.name AS issued_to_name FROM invoice_books b
       LEFT JOIN users u ON u.id = b.issued_to_user_id
      ORDER BY b.id DESC LIMIT 500`);
  const { books } = await serialAudit(conn);
  const byId = new Map(books.map((b) => [Number(b.book_id), b]));
  const s = modules814Settings(await settingsRow(conn));
  return {
    books: rows.map((r) => ({ ...r, audit: byId.get(Number(r.id)) || null })),
    mode: s.invoice_book_mode,
  };
}
async function useSerial(conn, data, user) {
  const label = cleanStr(data.serial_label || data.serial, 64);
  if (!label) vfail('serial_label', 'Enter the book serial.');
  const [rows] = await conn.query(
    'SELECT * FROM invoice_book_serials WHERE serial_label = ? LIMIT 1 FOR UPDATE',
    [label]);
  if (!rows.length) vfail('serial_label', `Serial ${label} is not in any invoice book.`);
  const serial = rows[0];
  if (serial.status === 'used') {
    vfail('serial_label', `Serial ${label} is already used${serial.invoice_ref ? ` on ${serial.invoice_ref}` : ''}. Duplicate serials are blocked.`);
  }
  if (serial.status === 'cancelled') {
    vfail('serial_label', `Serial ${label} was cancelled and cannot be used.`);
  }
  const invoiceId = cleanId(data.sale_invoice_id);
  let invoiceRef = cleanStr(data.invoice_ref, 100);
  if (invoiceId) {
    const [inv] = await conn.query(
      'SELECT id, posted_number, invoice_book_serial FROM sale_invoices WHERE id = ? LIMIT 1',
      [invoiceId]).catch(() => [[]]);
    if (!inv.length) vfail('sale_invoice_id', 'That invoice was not found.');
    if (inv[0].invoice_book_serial && inv[0].invoice_book_serial !== label) {
      vfail('serial_label',
        `That invoice already carries serial ${inv[0].invoice_book_serial}.`);
    }
    invoiceRef = invoiceRef || inv[0].posted_number;
    await conn.query(
      'UPDATE sale_invoices SET invoice_book_id = ?, invoice_book_serial = ? WHERE id = ?',
      [serial.book_id, label, invoiceId]).catch(() => {});
  }
  await conn.query(
    `UPDATE invoice_book_serials SET status = 'used', sale_invoice_id = ?,
       invoice_ref = ?, used_date = ? WHERE id = ?`,
    [invoiceId, invoiceRef, cleanDate(data.used_date) || todayStr(), serial.id]);
  await audit(conn, 'invoice_books', 'use_serial', 'invoice_book_serial',
    serial.id, { serial: label, sale_invoice_id: invoiceId }, user);
  const [after] = await conn.query(
    'SELECT * FROM invoice_book_serials WHERE id = ? LIMIT 1', [serial.id]);
  return after[0];
}
async function cancelSerial(conn, data, user) {
  const label = cleanStr(data.serial_label || data.serial, 64);
  if (!label) vfail('serial_label', 'Enter the book serial.');
  const [rows] = await conn.query(
    'SELECT * FROM invoice_book_serials WHERE serial_label = ? LIMIT 1 FOR UPDATE',
    [label]);
  if (!rows.length) vfail('serial_label', `Serial ${label} is not in any invoice book.`);
  if (rows[0].status === 'used') {
    vfail('serial_label', 'A used serial cannot be cancelled; it stays on its invoice.');
  }
  if (rows[0].status === 'cancelled') return { ...rows[0], already_cancelled: true };
  await conn.query(
    `UPDATE invoice_book_serials SET status = 'cancelled',
       cancelled_reason = ? WHERE id = ?`,
    [cleanStr(data.reason, 500) || 'Cancelled', rows[0].id]);
  await audit(conn, 'invoice_books', 'cancel_serial', 'invoice_book_serial',
    rows[0].id, { serial: label, reason: data.reason || null }, user);
  const [after] = await conn.query(
    'SELECT * FROM invoice_book_serials WHERE id = ? LIMIT 1', [rows[0].id]);
  return after[0];
}

// ---- Sale-time tags: shift + serial + sample-only guard ----
// Called inside the sale transaction. Off/Warn never block retail;
// only an explicit Enforce (shift) / Required (serial) setting the
// owner turned on can refuse a bill, with a plain message.
async function prepareSaleTags(conn, { data, user }) {
  await ensureModules814Schema().catch(() => {});
  const s = modules814Settings(await settingsRow(conn));
  const warnings = [];
  // Samples can never be sold: a sample-only product refuses the bill.
  const items = Array.isArray(data.items) ? data.items : [];
  const productIds = [...new Set(items.map((i) => Number(i.product_id)).filter(Boolean))];
  if (productIds.length) {
    const [flagged] = await conn.query(
      `SELECT id, name FROM products
        WHERE id IN (${productIds.map(() => '?').join(',')})
          AND COALESCE(is_sample_only,0) = 1`, productIds).catch(() => [[]]);
    if (flagged.length) {
      vfail('items',
        `"${flagged[0].name}" is sample-only stock and cannot be sold. Give it from Samples Register.`);
    }
  }
  // Shift tag: the seller's open shift, when one exists.
  let shiftId = cleanId(data.shift_id);
  if (!shiftId && user) {
    const [open] = await conn.query(
      "SELECT id FROM shifts WHERE user_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1",
      [user.id]).catch(() => [[]]);
    shiftId = open[0]?.id || null;
  } else if (shiftId) {
    const [rows] = await conn.query(
      "SELECT id, status FROM shifts WHERE id = ? LIMIT 1", [shiftId])
      .catch(() => [[]]);
    if (!rows.length || rows[0].status !== 'open') {
      vfail('shift_id', 'That shift is not open.');
    }
  }
  if (!shiftId && s.shift_require_mode === 'enforce') {
    fail(422,
      'Cannot save this bill: no shift is open for you. Open your shift first, '
      + 'or set Settings > Money > Require shift to Warn or Off.',
      { shift_id: ['No open shift.'] });
  }
  if (!shiftId && s.shift_require_mode === 'warn') {
    warnings.push('shift_missing');
  }
  // Invoice book serial: validated now, consumed after insert.
  const serial = cleanStr(data.invoice_book_serial || data.book_serial, 64);
  let bookId = null;
  if (serial) {
    const [rows] = await conn.query(
      'SELECT * FROM invoice_book_serials WHERE serial_label = ? LIMIT 1 FOR UPDATE',
      [serial]).catch(() => [[]]);
    if (!rows.length) vfail('invoice_book_serial', `Serial ${serial} is not in any invoice book.`);
    if (rows[0].status === 'used') {
      vfail('invoice_book_serial', `Serial ${serial} is already used. Duplicate serials are blocked.`);
    }
    if (rows[0].status === 'cancelled') {
      vfail('invoice_book_serial', `Serial ${serial} was cancelled and cannot be used.`);
    }
    bookId = rows[0].book_id;
  } else if (s.invoice_book_mode === 'required') {
    fail(422,
      'Cannot save this bill: no invoice book serial is entered. '
      + 'Enter the paper book serial, or set Settings > Sales > Invoice books to Optional or Off.',
      { invoice_book_serial: ['Serial required.'] });
  }
  return { shift_id: shiftId, invoice_book_id: bookId,
    invoice_book_serial: serial, warnings };
}
async function consumeSaleTags(conn, tags, invoiceId, postedNumber, user) {
  if (!tags) return;
  try {
    await conn.query(
      `UPDATE sale_invoices SET shift_id = ?, invoice_book_id = ?,
         invoice_book_serial = ? WHERE id = ?`,
      [tags.shift_id || null, tags.invoice_book_id || null,
        tags.invoice_book_serial || null, invoiceId]);
  } catch (_) { /* columns ensured at boot; tag is best-effort here */ }
  if (tags.invoice_book_serial) {
    await conn.query(
      `UPDATE invoice_book_serials SET status = 'used', sale_invoice_id = ?,
         invoice_ref = ?, used_date = ?
        WHERE serial_label = ? AND status = 'unused'`,
      [invoiceId, postedNumber || null, todayStr(), tags.invoice_book_serial]);
    await audit(conn, 'invoice_books', 'use_serial', 'sale_invoice',
      invoiceId, { serial: tags.invoice_book_serial }, user);
  }
}

// ---- Opening / migration: preview-first, idempotent ----
// Preview writes nothing and posts no money/stock. Apply records a
// batch hash; re-applying the same rows is a no-op.
function openingHash(kind, rows) {
  return crypto.createHash('sha256')
    .update(JSON.stringify({ kind, rows })).digest('hex');
}
async function openingPreview(conn, kind, rowsInput) {
  const rows = Array.isArray(rowsInput) ? rowsInput : [];
  if (!rows.length) vfail('rows', 'Add at least one opening row.');
  const errors = []; const preview = [];
  if (kind === 'cheques') {
    for (const [i, r] of rows.entries()) {
      const partyType = r.direction === 'issued' ? 'supplier' : 'customer';
      const partyId = cleanId(r.party_id ?? r.customer_id ?? r.supplier_id);
      const party = partyId ? await partyName(conn, partyType, partyId) : null;
      const amount = r2(r.amount);
      const rowErrors = [];
      if (!party) rowErrors.push(`${partyType} not found`);
      if (!cleanStr(r.cheque_number, 100)) rowErrors.push('cheque number missing');
      if (!(amount > 0)) rowErrors.push('amount must be more than zero');
      if (!cleanDate(r.cheque_date)) rowErrors.push('cheque date wrong');
      if (party && r.cheque_number) {
        // eslint-disable-next-line no-await-in-loop
        const [dup] = await conn.query(
          `SELECT id FROM cheque_register WHERE party_type = ? AND party_id = ?
             AND cheque_number = ? AND COALESCE(bank_name,'') = COALESCE(?, '')
             AND status <> 'bounced' LIMIT 1`,
          [partyType, partyId, cleanStr(r.cheque_number, 100),
            cleanStr(r.bank_name, 255)]);
        if (dup.length) rowErrors.push('already in register');
      }
      if (rowErrors.length) errors.push({ row: i + 1, errors: rowErrors });
      preview.push({ ...r, party_name: party?.name || null, amount,
        ok: rowErrors.length === 0 });
    }
  } else if (kind === 'samples') {
    for (const [i, r] of rows.entries()) {
      const pid = cleanId(r.product_id);
      const [p] = pid
        ? await conn.query('SELECT id, name FROM products WHERE id = ? LIMIT 1', [pid])
        : [[]];
      const rowErrors = [];
      if (!p.length) rowErrors.push('product not found');
      if (!(r3(r.qty ?? r.quantity) > 0)) rowErrors.push('qty must be more than zero');
      if (r.expiry_date && !cleanDate(r.expiry_date)) rowErrors.push('expiry date wrong');
      if (rowErrors.length) errors.push({ row: i + 1, errors: rowErrors });
      preview.push({ ...r, product_name: p[0]?.name || null,
        ok: rowErrors.length === 0 });
    }
  } else if (kind === 'serials') {
    for (const [i, r] of rows.entries()) {
      const label = cleanStr(r.serial_label || r.serial, 64);
      const rowErrors = [];
      if (!label) rowErrors.push('serial missing');
      if (label) {
        // eslint-disable-next-line no-await-in-loop
        const [ex] = await conn.query(
          'SELECT status FROM invoice_book_serials WHERE serial_label = ? LIMIT 1',
          [label]);
        if (ex.length && ex[0].status === 'used') rowErrors.push('serial already used');
        if (!ex.length) rowErrors.push('serial not in any book (create the book first)');
      }
      if (rowErrors.length) errors.push({ row: i + 1, errors: rowErrors });
      preview.push({ ...r, serial_label: label, ok: rowErrors.length === 0 });
    }
  } else {
    vfail('kind', 'Opening kind must be cheques, samples, or serials.');
  }
  return {
    kind, rows: preview, errors, ok: errors.length === 0,
    batch_hash: openingHash(kind, rows),
    note: 'Preview only: nothing was saved, no money or stock posted.',
  };
}
async function openingApply(conn, kind, rowsInput, user) {
  // Idempotent first: the same rows re-applied are a no-op even
  // though they now exist in the register (preview would flag them).
  const hash = openingHash(kind, Array.isArray(rowsInput) ? rowsInput : []);
  const [ex] = await conn.query(
    'SELECT id FROM modules814_opening_batches WHERE kind = ? AND batch_hash = ? LIMIT 1',
    [kind, hash]);
  if (ex.length) {
    return { kind, already_applied: true, batch_id: ex[0].id, applied: 0 };
  }
  const preview = await openingPreview(conn, kind, rowsInput);
  if (!preview.ok) {
    fail(422, 'Fix the opening rows first; nothing was saved.',
      { rows: preview.errors.map((e) => `Row ${e.row}: ${e.errors.join(', ')}`) });
  }
  const [ins] = await conn.query(
    `INSERT INTO modules814_opening_batches (kind, batch_hash, detail_json, created_by)
     VALUES (?, ?, ?, ?)`,
    [kind, preview.batch_hash,
      JSON.stringify({ rows: rowsInput.length }).slice(0, 1000),
      user ? user.id : null]);
  const batchId = ins.insertId;
  let applied = 0;
  for (const r of rowsInput) {
    if (kind === 'cheques') {
      // eslint-disable-next-line no-await-in-loop
      await createCheque(conn, r, user, { openingBatchId: batchId });
    } else if (kind === 'samples') {
      // eslint-disable-next-line no-await-in-loop
      await receiveSample(conn, r, user, { openingBatchId: batchId });
    } else {
      // eslint-disable-next-line no-await-in-loop
      await useSerial(conn, { ...r, invoice_ref: r.invoice_ref || 'Opening history' }, user);
      // eslint-disable-next-line no-await-in-loop
      await conn.query(
        'UPDATE invoice_book_serials SET opening_batch_id = ? WHERE serial_label = ?',
        [batchId, cleanStr(r.serial_label || r.serial, 64)]);
    }
    applied += 1;
  }
  await audit(conn, 'opening', `apply_${kind}`, 'opening_batch', batchId,
    { applied }, user);
  return { kind, already_applied: false, batch_id: batchId, applied };
}

module.exports = {
  MODULES814_PERMISSIONS, SETTINGS_COLUMNS, SHIFT_MODES, BOOK_MODES,
  normalizeShiftMode, normalizeBookMode, modules814Settings, settingsRow,
  ensureModules814Schema, withTx, audit,
  URDU_REPORTS, PAPER, paperOf, urduReportData, urduReportHtml,
  EXCEL_COLUMNS, validateExcelColumns, companyExcelData, excelFormatFile,
  listExcelFormats, saveExcelFormat, excelReminders,
  listWarrantyGroups, saveWarrantyGroup, assignProductWarranty,
  warrantySplit, warrantySplitForInvoice, warrantyPrintHtml,
  createCheque, transitionCheque, listCheques, chequeRow, depositSlipHtml,
  receiveSample, issueSample, issueVisitSamples, samplesOverview,
  openShift, closeShift, approveShift, listShifts, shiftFigures,
  shiftZReportHtml, shapeShift,
  createInvoiceBook, listInvoiceBooks, serialAudit, useSerial, cancelSerial,
  prepareSaleTags, consumeSaleTags,
  openingPreview, openingApply, openingHash,
  fmtMoney, fmtQty,
};

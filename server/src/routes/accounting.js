// Accounting — port of App\Http\Controllers\AccountingController +
// App\Services\AccountingService (overview, chart of accounts, journal
// entries, tax rates). The tax-return report (getTaxReport) is NOT ported:
// it belongs to the Reports module, not this controller's routes.
const express = require('express');
const { pool } = require('../db');
const { validationError, serialize, todayStr } = require('../helpers');
const { checkStringLengths } = require('../crud');
const { authMiddleware, requirePerm } = require('../auth');
const accounts = require('./accounts');
const { currentTerminalId, emitActorEvent } = require('../services/actorContext');
const purchaseTax = require('../services/purchaseTax');

const router = express.Router();
router.use(authMiddleware);
// Per-item purchase tax total columns (claimable GST / WHT below) may
// not exist on an unmigrated DB yet — runtime ensure (cached).
router.use(async (req, res, next) => {
  try { await purchaseTax.ensurePurchaseTaxSchema(); } catch { /* migrator backstop */ }
  next();
});

const { withTx, deposit, withdraw, resolveAccount } = accounts;

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const num = (v) => Number(v || 0);

// Strict YYYY-MM-DD check (SQ3-BUG-01/03): Date.parse rolls calendar-impossible
// dates over (2026-02-30 parses as Mar-02), so verify the parsed components
// match the input instead of trusting the parse alone.
const isDateStr = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
};

function boolify(row, fields) {
  if (!row) return row;
  for (const f of fields) if (row[f] !== undefined && row[f] !== null) row[f] = !!row[f];
  return row;
}

function monthStartStr(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`;
}

// purchase_returns.date and payments.payment_date carry times ('YYYY-MM-DD HH:MM:SS',
// second granularity), while every other date column in these reports is date-only.
// A bare 'YYYY-MM-DD' end bound would drop the whole last day's daytime rows from
// BETWEEN / <= ranges on those two tables, so extend it to end of day for them only.
function endOfDayStr(s) {
  const t = String(s || '');
  return t.length === 10 ? `${t} 23:59:59` : t;
}

// OPTIMIZATION: table existence never changes at runtime (only migrations
// add tables, and the server restarts for those) — cache it per process
// instead of an INFORMATION_SCHEMA query on every call. Same pattern as
// reports.js.
const tableExistsCache = new Map();
async function tableExists(conn, name) {
  if (tableExistsCache.has(name)) return tableExistsCache.get(name);
  const [[row]] = await conn.query(
    'SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
    [name]
  );
  const exists = Number(row.n) > 0;
  tableExistsCache.set(name, exists);
  return exists;
}

// Same caching for columns added by feature ensures (loyalty/insurance
// tender columns): an unmigrated DB must read them as 0, not 500.
const columnExistsCache = new Map();
async function columnExists(conn, table, column) {
  const key = `${table}.${column}`;
  if (columnExistsCache.has(key)) return columnExistsCache.get(key);
  let exists = false;
  try {
    const [rows] = await conn.query(`SHOW COLUMNS FROM ${table}`);
    exists = rows.some((r) => r.Field === column);
  } catch { exists = false; }
  columnExistsCache.set(key, exists);
  return exists;
}

// Standard Chart of Accounts + Tax Rates (migration 2026_10_29_000001).
// AccountingService::ensureDefaults re-seeds these when the CoA is empty.
const DEFAULT_COA = [
  ['1010', 'Cash & Bank Equivalents (Treasury)', 'asset', 'cash_bank', 'debit', 'cash_and_banks', 1, 'Cash in hand, active drawers, commercial bank accounts, and mobile wallets'],
  ['1200', 'Accounts Receivable (Trade Debtors)', 'asset', 'accounts_receivable', 'debit', 'accounts_receivable', 1, 'Receivable balances due from credit customers'],
  ['1300', 'Merchandise Inventory (Stock-on-Hand)', 'asset', 'inventory', 'debit', 'merchandise_inventory', 1, 'On-hand product inventory valued at weighted-average cost'],
  ['1400', 'Input Tax Receivable (Purchase GST/VAT)', 'asset', 'tax_receivable', 'debit', 'input_tax_receivable', 1, 'Input sales tax / VAT paid on supplier purchases claimable against output tax'],
  ['1450', 'Advance Income Tax Receivable (236H)', 'asset', 'tax_receivable', 'debit', 'advance_tax_receivable', 0, 'Advance tax u/s 236H paid on purchases, adjustable in annual return'],
  ['1500', 'Prepayments & Supplier Advances', 'asset', 'current_asset', 'debit', 'supplier_advances', 0, 'Advance payments, security deposits, and prepaid store expenses'],
  ['1600', 'Store Equipment, Fixtures & Fixed Assets', 'asset', 'fixed_asset', 'debit', 'fixed_assets', 0, 'Shelving, refrigerators, generators, POS hardware, and vehicles'],
  ['2100', 'Accounts Payable (Trade Creditors)', 'liability', 'accounts_payable', 'credit', 'accounts_payable', 1, 'Payable balances owed to pharmaceutical & wholesale suppliers'],
  ['2200', 'Output Tax Payable (Sales GST/VAT)', 'liability', 'tax_payable', 'credit', 'output_tax_payable', 1, 'Output GST / VAT collected on customer sales invoices'],
  ['2300', 'Withholding Tax (WHT) & Statutory Dues Payable', 'liability', 'tax_payable', 'credit', 'withholding_tax_payable', 0, 'Withholding tax deducted on supplier payments and statutory obligations'],
  ['2400', 'Accrued Expenses & Short-Term Liabilities', 'liability', 'current_liability', 'credit', 'accrued_liabilities', 0, 'Unpaid utility bills, rent accruals, and customer credit notes'],
  ['3100', "Owner's Capital & Opening Equity Reserve", 'equity', 'equity', 'credit', 'owners_capital', 1, 'Owner capital contributions and opening inventory/treasury equity reserve'],
  ['3200', "Owner's Drawings & Distributions", 'equity', 'equity', 'debit', 'owners_drawings', 0, 'Personal withdrawals and profit distributions to owners/partners'],
  ['3300', 'Retained Earnings & Cumulative Net Income', 'equity', 'equity', 'credit', 'retained_earnings', 1, 'Accumulated net operating earnings retained in the business'],
  ['4100', 'Gross Sales Revenue (Retail & Wholesale)', 'revenue', 'sales_revenue', 'credit', 'gross_sales_revenue', 1, 'Legacy combined sales revenue (pre channel split)'],
  ['4110', 'Retail Sales Revenue', 'revenue', 'sales_revenue', 'credit', 'retail_sales_revenue', 1, 'Gross revenue from retail counter sales'],
  ['4120', 'Wholesale Sales Revenue', 'revenue', 'sales_revenue', 'credit', 'wholesale_sales_revenue', 1, 'Gross revenue from wholesale distribution sales'],
  ['4200', 'Sales Returns & Allowances (Contra-Revenue)', 'revenue', 'contra_revenue', 'debit', 'sales_returns', 1, 'Merchandise returned by customers (net of tax)'],
  ['4300', 'Sales Discounts Allowed (Contra-Revenue)', 'revenue', 'contra_revenue', 'debit', 'sales_discounts', 1, 'Line-item and invoice-level promotional/trade discounts granted to customers'],
  ['4400', 'Other Operating Income & Supplier Rebates', 'revenue', 'other_income', 'credit', 'other_income', 0, 'Purchase trade discounts, supplier rebates, and miscellaneous income'],
  ['5100', 'Cost of Goods Sold (COGS)', 'expense', 'cogs', 'debit', 'cost_of_goods_sold', 1, 'Direct inventory cost of items sold (net of returned item cost)'],
  ['5200', 'Inventory Shrinkage, Quarantine & Expiry Write-Offs', 'expense', 'cogs', 'debit', 'inventory_shrinkage', 1, 'Expired batch disposals, quarantine write-offs, and negative stocktake variances'],
  ['5300', 'Store Operating & Administrative Expenses (OpEx)', 'expense', 'operating_expense', 'debit', 'operating_expenses', 1, 'Rent, salaries, electricity, delivery fuel, and general store expenses'],
  ['5400', 'Depreciation & Amortization Expense', 'expense', 'operating_expense', 'debit', 'depreciation_expense', 0, 'Periodic depreciation of store equipment, fixtures, and vehicles'],
];

const DEFAULT_TAX_RATES = [
  ['Standard GST / VAT (18%)', 'GST-18', 18.00, 'both', 1, 'Standard statutory General Sales Tax (18%)'],
  ['Standard GST (17%)', 'GST-17', 17.00, 'both', 0, 'Standard Sales Tax 17%'],
  ['Reduced Retail / Pharma Tax (5%)', 'GST-5', 5.00, 'both', 0, 'Reduced statutory tax rate (5%)'],
  ['Further Tax - Unregistered Buyer (4%)', 'FT-4', 4.00, 'sales', 0, 'Further tax on wholesale supplies to unregistered persons'],
  ['Advance / Withholding Tax u/s 236G/H (1%)', 'WHT-1', 1.00, 'withholding', 0, 'Advance withholding tax on distribution / retail supplies'],
  ['Zero-Rated / Essential Medicine (0%)', 'ZERO-0', 0.00, 'both', 0, 'Zero-rated / Essential pharmaceutical or grocery supplies'],
];

async function ensureDefaults(conn) {
  if (!(await tableExists(conn, 'chart_of_accounts'))) return;
  const [[cnt]] = await conn.query('SELECT COUNT(*) AS n FROM chart_of_accounts');
  if (Number(cnt.n) === 0) {
    for (const [code, name, type, sub, nb, key, sys, desc] of DEFAULT_COA) {
      await conn.query(
        `INSERT IGNORE INTO chart_of_accounts (code, name, account_type, sub_type, normal_balance, system_key, opening_balance, is_system, is_active, description)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, 1, ?)`,
        [code, name, type, sub, nb, key, sys, desc]
      );
    }
  }
  if (await tableExists(conn, 'tax_rates')) {
    const [[tcnt]] = await conn.query('SELECT COUNT(*) AS n FROM tax_rates');
    if (Number(tcnt.n) === 0) {
      for (const [name, code, rate, type, isDef, desc] of DEFAULT_TAX_RATES) {
        await conn.query(
          'INSERT IGNORE INTO tax_rates (name, code, rate, type, is_default, is_active, description) VALUES (?, ?, ?, ?, ?, 1, ?)',
          [name, code, rate, type, isDef, desc]
        );
      }
    }
  }
}

async function getChartOfAccounts(conn, activeOnly = false) {
  await ensureDefaults(conn);
  const [rows] = await conn.query(
    `SELECT * FROM chart_of_accounts${activeOnly ? ' WHERE is_active = 1' : ''} ORDER BY code`
  );
  return rows.map((r) => serialize(boolify({ ...r }, ['is_system', 'is_active'])));
}

async function getTaxRates(conn, activeOnly = false, search = '') {
  await ensureDefaults(conn);
  if (!(await tableExists(conn, 'tax_rates'))) return [];
  const where = [];
  const params = [];
  if (activeOnly) where.push('is_active = 1');
  // SQ7-BUG-05 sweep: ?search= was silently ignored. Match name or code.
  if (String(search || '').trim() !== '') {
    const s = `%${String(search).trim()}%`;
    where.push('(name LIKE ? OR code LIKE ?)');
    params.push(s, s);
  }
  const [rows] = await conn.query(
    `SELECT * FROM tax_rates${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY is_default DESC, rate DESC, name`,
    params
  );
  return rows.map((r) => serialize(boolify({ ...r }, ['is_default', 'is_active'])));
}

async function generateEntryNumber(conn, dateStr) {
  const prefix = 'JV-' + dateStr.replace(/-/g, '') + '-';
  const [rows] = await conn.query(
    'SELECT entry_number FROM journal_entries WHERE entry_number LIKE ? ORDER BY id DESC LIMIT 1',
    [`${prefix}%`]
  );
  let next = 1;
  if (rows.length) {
    const m = /-(\d+)$/.exec(rows[0].entry_number);
    next = m ? parseInt(m[1], 10) + 1 : 1;
  } else {
    const [[cnt]] = await conn.query('SELECT COUNT(*) AS n FROM journal_entries');
    next = Number(cnt.n) + 1;
  }
  return prefix + String(next).padStart(4, '0');
}

async function loadJournalEntry(conn, id) {
  const [rows] = await conn.query('SELECT * FROM journal_entries WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const entry = serialize({ ...rows[0] });
  const [lines] = await conn.query(
    `SELECT jel.*, coa.code AS account_code, coa.name AS account_name
     FROM journal_entry_lines jel
     LEFT JOIN chart_of_accounts coa ON coa.id = jel.chart_of_account_id
     WHERE jel.journal_entry_id = ? ORDER BY jel.id`,
    [id]
  );
  entry.lines = lines.map((l) => ({
    ...serialize(l),
    account: l.chart_of_account_id ? { id: l.chart_of_account_id, code: l.account_code, name: l.account_name } : null,
  }));
  if (entry.created_by) {
    const [[u]] = await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [entry.created_by]);
    entry.creator = u || null;
  } else entry.creator = null;
  if (entry.reversed_by) {
    const [[u]] = await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [entry.reversed_by]);
    entry.reversed_by_user = u || null;
  } else entry.reversed_by_user = null;
  if (entry.account_id) {
    const [[a]] = await conn.query('SELECT id, name, type FROM accounts WHERE id = ? LIMIT 1', [entry.account_id]);
    entry.treasury_account = a || null;
  } else entry.treasury_account = null;
  return entry;
}

// Cash/Bank COA ids (sub_type cash_bank or system_key cash_and_banks).
async function cashBankCoaIds(conn) {
  const [rows] = await conn.query(
    "SELECT id FROM chart_of_accounts WHERE sub_type = 'cash_bank' OR system_key = 'cash_and_banks'"
  );
  return new Set(rows.map((r) => Number(r.id)));
}

// Net cash delta of a set of lines: sum(debit - credit) over cash/bank lines.
function netCashDelta(lines, cashIds) {
  let delta = 0;
  for (const l of lines) {
    if (cashIds.has(Number(l.chart_of_account_id))) delta = r2(delta + (num(l.debit) - num(l.credit)));
  }
  return delta;
}

// AccountingService::createJournalEntry — validates balance, posts in one transaction.
async function createJournalEntryTx(conn, data, userId) {
  await ensureDefaults(conn);
  const lines = data.lines || [];
  if (!Array.isArray(lines) || lines.length < 2) {
    throw Object.assign(new Error('A double-entry journal voucher requires at least 2 lines (Debit and Credit).'), { status: 422, field: 'lines' });
  }
  const normalized = [];
  let totalDebit = 0, totalCredit = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] || {};
    const coaId = Number(line.chart_of_account_id || 0);
    const debit = r2(Math.max(0, num(line.debit)));
    const credit = r2(Math.max(0, num(line.credit)));
    if (coaId <= 0) {
      throw Object.assign(new Error('Please select a valid account for each journal line.'), { status: 422, field: `lines.${idx}.chart_of_account_id` });
    }
    if (debit <= 0 && credit <= 0) continue;
    if (debit > 0 && credit > 0) {
      throw Object.assign(new Error('A single journal line cannot have both Debit and Credit amounts.'), { status: 422, field: `lines.${idx}.debit` });
    }
    totalDebit = r2(totalDebit + debit);
    totalCredit = r2(totalCredit + credit);
    normalized.push({
      chart_of_account_id: coaId,
      party_type: line.party_type || null,
      party_id: line.party_id ? Number(line.party_id) : null,
      description: String(line.description || '').trim() || null,
      debit, credit,
    });
  }
  if (normalized.length < 2) {
    throw Object.assign(new Error('At least two non-zero journal lines are required.'), { status: 422, field: 'lines' });
  }
  if (totalDebit <= 0 || Math.abs(totalDebit - totalCredit) > 0.009) {
    throw Object.assign(new Error(
      `Journal entry is unbalanced: Total Debit (${totalDebit.toFixed(2)}) must equal Total Credit (${totalCredit.toFixed(2)}).`
    ), { status: 422, field: 'total_debit' });
  }
  // All referenced CoA rows must exist.
  const coaIds = [...new Set(normalized.map((l) => l.chart_of_account_id))];
  const [found] = await conn.query(`SELECT id FROM chart_of_accounts WHERE id IN (${coaIds.map(() => '?').join(',')})`, coaIds);
  if (found.length !== coaIds.length) {
    throw Object.assign(new Error('The selected chart of account id is invalid.'), { status: 422, field: 'lines.0.chart_of_account_id' });
  }
  const entryDate = (data.entry_date || todayStr()).slice(0, 10);
  const entryNumber = data.entry_number ? String(data.entry_number).trim() : await generateEntryNumber(conn, entryDate);
  let treasuryAccountId = data.account_id ? Number(data.account_id) : null;
  if (treasuryAccountId) {
    const [[acc]] = await conn.query('SELECT id FROM accounts WHERE id = ? LIMIT 1', [treasuryAccountId]);
    if (!acc) throw Object.assign(new Error('The selected account id is invalid.'), { status: 422, field: 'account_id' });
  } else {
    // R18-BUG-04: a JE with a Cash/Bank CoA line but no header account_id
    // posted to TB 1010 while the cash account never moved (TB Cash
    // diverged from the drawer). A JE debiting Cash IS a cash receipt —
    // resolve the default cash account so the line moves cash, and store
    // that id as the JE's account_id: the reversal path then unwinds it,
    // and the trial balance stops counting the JE as unsynced (otherwise
    // the move would double-count in TB 1010). No cash lines → no
    // resolution, behaviour unchanged.
    const cashIds = await cashBankCoaIds(conn);
    if (Math.abs(netCashDelta(normalized, cashIds)) > 0.009) {
      const resolved = await resolveAccount(conn, null, 'cash');
      if (resolved?.id) treasuryAccountId = Number(resolved.id);
    }
  }
  const [ins] = await conn.query(
    `INSERT INTO journal_entries (entry_number, entry_date, reference_type, reference_number, account_id, description, total_debit, total_credit, status, created_by, terminal_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?)`,
    [entryNumber, entryDate, data.reference_type || 'manual', data.reference_number || null,
     treasuryAccountId, String(data.description || 'Manual Journal Entry').trim(), totalDebit, totalCredit, userId || null, currentTerminalId()]
  );
  const entryId = ins.insertId;
  for (const l of normalized) {
    await conn.query(
      `INSERT INTO journal_entry_lines (journal_entry_id, chart_of_account_id, party_type, party_id, description, debit, credit)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [entryId, l.chart_of_account_id, l.party_type, l.party_id, l.description, l.debit, l.credit]
    );
  }
  // Sync the treasury account balance when a Cash/Bank CoA line was posted.
  if (treasuryAccountId) {
    const cashIds = await cashBankCoaIds(conn);
    const delta = netCashDelta(normalized, cashIds);
    if (Math.abs(delta) > 0.009) {
      const [[treasuryAcc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [treasuryAccountId]);
      if (treasuryAcc) {
        if (delta > 0) {
          await deposit(conn, treasuryAcc, delta, 'journal_entry', entryId, `JV ${entryNumber}: ${data.description || 'Manual Journal Entry'}`, userId);
        } else {
          await withdraw(conn, treasuryAcc, Math.abs(delta), 'journal_entry', entryId, `JV ${entryNumber}: ${data.description || 'Manual Journal Entry'}`, userId);
        }
      }
    }
  }
  return entryId;
}

// AccountingService::reverseJournalEntry.
async function reverseJournalEntryTx(conn, entry, reason, userId) {
  const [[locked]] = await conn.query('SELECT * FROM journal_entries WHERE id = ? FOR UPDATE', [entry.id]);
  if (!locked || locked.status === 'reversed') {
    throw Object.assign(new Error('This journal entry has already been reversed.'), { status: 422, field: 'status' });
  }
  entry = locked;
  const [lines] = await conn.query('SELECT * FROM journal_entry_lines WHERE journal_entry_id = ?', [entry.id]);
  if (entry.account_id) {
    const [[treasuryAcc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [entry.account_id]);
    if (treasuryAcc) {
      const cashIds = await cashBankCoaIds(conn);
      const delta = netCashDelta(lines, cashIds);
      if (Math.abs(delta) > 0.009) {
        if (delta > 0) {
          await withdraw(conn, treasuryAcc, delta, 'journal_entry_reversal', entry.id, `Reversal of JV ${entry.entry_number}: ${reason}`, userId);
        } else {
          await deposit(conn, treasuryAcc, Math.abs(delta), 'journal_entry_reversal', entry.id, `Reversal of JV ${entry.entry_number}: ${reason}`, userId);
        }
      }
    }
  }
  await conn.query(
    "UPDATE journal_entries SET status = 'reversed', reversed_by = ?, reversed_at = NOW(), reversal_reason = ? WHERE id = ?",
    [userId || null, reason.trim(), entry.id]
  );
  await emitActorEvent(conn, {
    userId: userId || null,
    action: 'void', entityType: 'journal_entry', entityId: entry.id,
    detail: { entry_number: entry.entry_number, reason: reason.trim() },
  });
  return entry.id;
}

// ---- General ledger (manual JVs + system auto-postings) ----
// Port of AccountingService::getGeneralLedger.
async function getGeneralLedger(conn, filters) {
  const from = filters.from || monthStartStr();
  const to = filters.to || todayStr();
  const source = filters.source || 'all';
  const search = String(filters.q || '').trim().toLowerCase();
  const entries = [];

  if (['all', 'manual'].includes(source)) {
    const [jes] = await conn.query(
      `SELECT je.*, u.name AS creator_name, a.name AS treasury_name
       FROM journal_entries je
       LEFT JOIN users u ON u.id = je.created_by
       LEFT JOIN accounts a ON a.id = je.account_id
       WHERE je.entry_date BETWEEN ? AND ? ORDER BY je.entry_date DESC, je.id DESC`,
      [from, endOfDayStr(to)]
    );
    for (const je of jes) {
      const [lines] = await conn.query(
        `SELECT jel.*, coa.code AS account_code, coa.name AS account_name
         FROM journal_entry_lines jel LEFT JOIN chart_of_accounts coa ON coa.id = jel.chart_of_account_id
         WHERE jel.journal_entry_id = ? ORDER BY jel.id`,
        [je.id]
      );
      entries.push({
        id: 'JV-' + je.id,
        raw_id: je.id,
        is_manual: true,
        entry_number: je.entry_number,
        entry_date: String(je.entry_date).slice(0, 10),
        source_type: je.reference_type || 'manual',
        source_label: String(je.reference_type || 'Manual JV').replace(/_/g, ' ').toUpperCase(),
        reference_number: je.reference_number,
        description: je.description,
        total_debit: r2(je.total_debit),
        total_credit: r2(je.total_credit),
        status: je.status,
        created_by_name: je.creator_name || 'System',
        lines: lines.map((l) => ({
          account_code: l.account_code || '—',
          account_name: l.account_name || 'Account',
          description: l.description,
          debit: r2(l.debit),
          credit: r2(l.credit),
        })),
      });
    }
  }

  if (['all', 'sale'].includes(source)) {
    const [sales] = await conn.query(
      `SELECT si.*, c.name AS customer_name FROM sale_invoices si
       LEFT JOIN customers c ON c.id = si.customer_id
       WHERE si.date BETWEEN ? AND ? AND (si.status IS NULL OR si.status != 'reversed')
       ORDER BY si.date DESC, si.id DESC LIMIT 150`,
      [from, endOfDayStr(to)]
    );
    for (const s of sales) {
      const total = r2(s.total), tax = r2(s.tax_amount), billDisc = r2(s.discount_amount);
      const advCharge = String(s.advance_tax_mode || '') === 'charge' ? r2(s.advance_tax_amount) : 0;
      const gross = r2(s.gross_amount !== null && s.gross_amount !== undefined ? s.gross_amount : (total - tax - advCharge + billDisc));
      // Item discount is inside gross: gross - item - bill + tax + adv = total.
      const itemDisc = r2(Math.max(0, gross - (total - tax - advCharge + billDisc)));
      const disc = r2(billDisc + itemDisc);
      const rawReceived = (s.invoice_type || 'debit') === 'debit' && num(s.total_receive) <= 0 ? total : r2(s.total_receive);
      const received = Math.min(total, rawReceived);
      const excessRecv = r2(Math.max(0, rawReceived - total));
      const arPortion = r2(Math.max(0, total - received));
      const lines = [];
      if (rawReceived > 0) lines.push({ account_code: '1010', account_name: 'Cash & Bank Equivalents', description: 'Payment received on sale', debit: rawReceived, credit: 0 });
      if (arPortion > 0) lines.push({ account_code: '1200', account_name: 'Accounts Receivable', description: s.customer_name || 'Customer Receivable', debit: arPortion, credit: 0 });
      if (disc > 0) lines.push({ account_code: '4300', account_name: 'Sales Discounts Allowed', description: itemDisc > 0 ? 'Item + invoice discount' : 'Invoice discount', debit: disc, credit: 0 });
      lines.push({ account_code: s.sale_type === 'wholesale' ? '4120' : '4110', account_name: s.sale_type === 'wholesale' ? 'Wholesale Sales Revenue' : 'Retail Sales Revenue', description: `${String(s.sale_type || 'retail')[0].toUpperCase()}${String(s.sale_type || 'retail').slice(1)} sale`, debit: 0, credit: gross });
      if (tax > 0) lines.push({ account_code: '2200', account_name: 'Output Tax Payable (GST/VAT)', description: `Output tax (${s.tax_percentage}%)`, debit: 0, credit: tax });
      if (advCharge > 0) lines.push({ account_code: '2210', account_name: 'Advance Tax Payable', description: 'Advance tax charged on sale', debit: 0, credit: advCharge });
      if (excessRecv > 0) lines.push({ account_code: '1200', account_name: 'Accounts Receivable', description: `${s.customer_name || 'Customer'} (Excess payment credited to ledger)`, debit: 0, credit: excessRecv });
      const sumDr = r2(lines.reduce((a, l) => a + l.debit, 0));
      entries.push({
        id: 'SI-' + s.id, raw_id: s.id, is_manual: false,
        entry_number: s.posted_number || ('SI-' + s.id),
        entry_date: String(s.date).slice(0, 10),
        source_type: 'sale', source_label: 'SALE INVOICE',
        reference_number: s.posted_number,
        description: 'Sale Invoice to ' + (s.customer_name || 'Walk-in Customer'),
        total_debit: sumDr, total_credit: sumDr, status: 'posted',
        created_by_name: 'Auto-Posted', lines,
      });
    }
  }

  if (['all', 'purchase'].includes(source)) {
    const [purchases] = await conn.query(
      `SELECT pi.*, s.name AS supplier_name FROM purchase_invoices pi
       LEFT JOIN suppliers s ON s.id = pi.supplier_id
       WHERE pi.posted_date BETWEEN ? AND ? AND (pi.status IS NULL OR pi.status != 'reversed')
       ORDER BY pi.posted_date DESC, pi.id DESC LIMIT 150`,
      [from, endOfDayStr(to)]
    );
    for (const p of purchases) {
      const total = r2(p.total_amount), tax = r2(p.tax_amount);
      // Per-item purchase taxes: inventory is the landed cost (goods
      // after bill discount + non-claimable GST + Further + FED);
      // claimable GST and Advance tax are receivables, WHT withheld
      // is a payable to FBR on top of the supplier payable/cash.
      const itemGst = r2(p.gst_amount), itemFurther = r2(p.further_amount);
      const itemFed = r2(p.fed_amount), itemWht = r2(p.wht_amount);
      const hasItemTax = itemGst > 0 || itemFurther > 0 || itemFed > 0 || itemWht > 0;
      const claimableGst = hasItemTax ? r2(p.gst_claimable_amount) : 0;
      const advTax = hasItemTax ? r2(p.advance_tax_amount) : 0;
      const invValue = hasItemTax
        ? r2(Math.max(0, total - claimableGst - advTax + itemWht))
        : r2(Math.max(0, total - tax));
      const rawPaid = (p.invoice_type || 'debit') === 'debit' && num(p.total_paid) <= 0 ? total : r2(p.total_paid);
      const paid = Math.min(total, rawPaid);
      const excessPaid = r2(Math.max(0, rawPaid - total));
      const apPortion = r2(Math.max(0, total - paid));
      const lines = [{ account_code: '1300', account_name: 'Merchandise Inventory', description: 'Stock receipt', debit: invValue, credit: 0 }];
      if (tax > 0) lines.push({ account_code: '1400', account_name: 'Input Tax Receivable (GST/VAT)', description: `Input tax (${p.tax_percentage}%)`, debit: tax, credit: 0 });
      if (claimableGst > 0) lines.push({ account_code: '1400', account_name: 'Input Tax Receivable (GST/VAT)', description: 'Claimable GST on purchase', debit: claimableGst, credit: 0 });
      if (advTax > 0) lines.push({ account_code: '1450', account_name: 'Advance Income Tax Receivable (236H)', description: 'Advance tax paid on purchase', debit: advTax, credit: 0 });
      if (excessPaid > 0) lines.push({ account_code: '2100', account_name: 'Accounts Payable', description: `${p.supplier_name || 'Supplier'} (Excess payment debited to ledger)`, debit: excessPaid, credit: 0 });
      if (rawPaid > 0) lines.push({ account_code: '1010', account_name: 'Cash & Bank Equivalents', description: 'Paid on purchase', debit: 0, credit: rawPaid });
      if (apPortion > 0) lines.push({ account_code: '2100', account_name: 'Accounts Payable', description: p.supplier_name || 'Supplier Payable', debit: 0, credit: apPortion });
      if (itemWht > 0) lines.push({ account_code: '2300', account_name: 'Withholding Tax (WHT) & Statutory Dues Payable', description: 'WHT withheld on purchase', debit: 0, credit: itemWht });
      const voucherTotal = r2(lines.reduce((a, l) => a + l.debit, 0));
      entries.push({
        id: 'PI-' + p.id, raw_id: p.id, is_manual: false,
        entry_number: p.posted_number || ('PI-' + p.id),
        entry_date: String(p.posted_date).slice(0, 10),
        source_type: 'purchase', source_label: 'PURCHASE INVOICE',
        reference_number: p.invoice_number || p.posted_number,
        description: 'Purchase from ' + (p.supplier_name || 'Supplier'),
        total_debit: voucherTotal, total_credit: voucherTotal, status: 'posted',
        created_by_name: 'Auto-Posted', lines,
      });
    }
  }

  if (['all', 'expense'].includes(source) && await tableExists(conn, 'expenses')) {
    const [expenses] = await conn.query(
      `SELECT e.*, ec.name AS category_name, ec.code AS category_code FROM expenses e
       LEFT JOIN expense_categories ec ON ec.id = e.expense_category_id
       WHERE e.date BETWEEN ? AND ? AND e.deleted_at IS NULL
       ORDER BY e.date DESC, e.id DESC LIMIT 100`,
      [from, endOfDayStr(to)]
    );
    for (const exp of expenses) {
      const amt = r2(exp.amount);
      const isWriteOff = ['stock_disposal_writeoff', 'stock_shrinkage_writeoff'].includes(exp.category_code);
      entries.push({
        id: 'EXP-' + exp.id, raw_id: exp.id, is_manual: false,
        entry_number: exp.expense_number || ('EXP-' + exp.id),
        entry_date: String(exp.date).slice(0, 10),
        source_type: 'expense', source_label: isWriteOff ? 'INVENTORY WRITE-OFF' : 'OPERATING EXPENSE',
        reference_number: exp.reference_number,
        description: (exp.category_name || 'Expense') + (exp.payee ? ` — ${exp.payee}` : ''),
        total_debit: amt, total_credit: amt, status: 'posted',
        created_by_name: 'Auto-Posted',
        lines: isWriteOff
          ? [
            { account_code: '5200', account_name: 'Inventory Shrinkage, Expiry & Damage Write-Off', description: exp.category_name || 'Inventory Write-Off', debit: amt, credit: 0 },
            { account_code: '1300', account_name: 'Merchandise Inventory', description: exp.reference_number || 'Stock Write-Off', debit: 0, credit: amt },
          ]
          : [
            { account_code: '5300', account_name: 'Store Operating Expenses', description: exp.category_name || 'Operating Expense', debit: amt, credit: 0 },
            { account_code: '1010', account_name: 'Cash & Bank Equivalents', description: String(exp.payment_method || 'cash')[0].toUpperCase() + String(exp.payment_method || 'cash').slice(1), debit: 0, credit: amt },
          ],
      });
    }
  }

  if (['all', 'payment'].includes(source)) {
    const [payments] = await conn.query(
      `SELECT p.*, c.name AS customer_name, s.name AS supplier_name FROM payments p
       LEFT JOIN customers c ON c.id = p.party_id AND p.party_type = 'customer'
       LEFT JOIN suppliers s ON s.id = p.party_id AND p.party_type = 'supplier'
       WHERE p.payment_date BETWEEN ? AND ? AND (p.status IS NULL OR p.status != 'reversed')
         AND (p.payment_method IS NULL OR p.payment_method != 'credit_note')
       ORDER BY p.payment_date DESC, p.id DESC LIMIT 100`,
      [from, endOfDayStr(to)]
    );
    for (const pay of payments) {
      const amt = r2(pay.amount);
      const isCust = pay.party_type === 'customer';
      const partyName = isCust ? (pay.customer_name || 'Customer') : (pay.supplier_name || 'Supplier');
      const methodLabel = String(pay.payment_method || 'cash').replace(/_/g, ' ');
      entries.push({
        id: 'PAY-' + pay.id, raw_id: pay.id, is_manual: false,
        entry_number: pay.payment_number || ('PAY-' + pay.id),
        entry_date: String(pay.payment_date).slice(0, 10),
        source_type: 'payment', source_label: isCust ? 'CUSTOMER RECEIPT' : 'SUPPLIER PAYMENT',
        reference_number: pay.reference,
        description: (isCust ? `Receipt from ${partyName}` : `Payment to ${partyName}`) + (pay.notes ? ` — ${pay.notes}` : ''),
        total_debit: amt, total_credit: amt, status: 'posted',
        created_by_name: 'Auto-Posted',
        lines: isCust
          ? [
            { account_code: '1010', account_name: 'Cash & Bank Equivalents', description: methodLabel[0].toUpperCase() + methodLabel.slice(1), debit: amt, credit: 0 },
            { account_code: '1200', account_name: 'Accounts Receivable', description: partyName, debit: 0, credit: amt },
          ]
          : [
            { account_code: '2100', account_name: 'Accounts Payable', description: partyName, debit: amt, credit: 0 },
            { account_code: '1010', account_name: 'Cash & Bank Equivalents', description: methodLabel[0].toUpperCase() + methodLabel.slice(1), debit: 0, credit: amt },
          ],
      });
    }
  }

  let out = entries;
  if (search !== '') {
    out = entries.filter((e) =>
      String(e.entry_number || '').toLowerCase().includes(search) ||
      String(e.description || '').toLowerCase().includes(search) ||
      String(e.reference_number || '').toLowerCase().includes(search));
  }
  out.sort((a, b) => String(b.entry_date).localeCompare(String(a.entry_date)));
  const posted = out.filter((e) => e.status === 'posted');
  return {
    period: { from, to },
    entries: out,
    summary: {
      total_vouchers: out.length,
      manual_count: out.filter((e) => e.is_manual).length,
      total_debit: r2(posted.reduce((a, e) => a + num(e.total_debit), 0)),
      total_credit: r2(posted.reduce((a, e) => a + num(e.total_credit), 0)),
    },
  };
}

// ---- Operational metrics / trial balance / balance sheet / cash flow ----
// Port of AccountingService::computeOperationalMetrics, getTrialBalance,
// getBalanceSheet and getCashFlowStatement.

// CustomerLedger::getTotalReceivablesBalance (walk-in customers excluded).
async function totalReceivables(conn) {
  const [walkIn] = await conn.query(
    `SELECT id FROM customers WHERE UPPER(name) LIKE '%WALK-IN%' OR UPPER(name) LIKE '%WALK IN%' OR UPPER(name) LIKE '%WALK_IN%' OR UPPER(name) LIKE '%WALKIN%'`
  );
  const walkIds = walkIn.map((r) => Number(r.id));
  const notIn = walkIds.length ? ` AND cl.customer_id NOT IN (${walkIds.map(() => '?').join(',')})` : '';
  // R13-BUG-01: the stored invoice row must NOT be read as "received" here.
  // A rebuild stores total_received = MIN(rawRecv, total), i.e. ALL receipts
  // on the invoice — including amounts already allocated from a payment
  // record — while the payment rows below credit those same amounts again.
  // That double-count dropped TB 1200 by 3,010 on rebuilding customer 5.
  // Match the aging report's formula instead: received on an invoice row is
  // the LIVE sale_invoices.total_receive (capped at the invoice total), and
  // a payment row credits only its UNAPPLIED part (credited_amount minus
  // the payment's allocated_amount). Stored values are used only for rows
  // with no live invoice (manual entries / unlinked rows).
  const [invRows] = await conn.query(
    `SELECT cl.customer_id,
            SUM(COALESCE(cl.invoice_total, 0)) AS total_inv,
            SUM(CASE WHEN si.id IS NOT NULL THEN LEAST(COALESCE(cl.invoice_total, 0), GREATEST(COALESCE(si.total_receive, 0), 0)) WHEN COALESCE(cl.total_received, 0) < COALESCE(cl.invoice_total, 0) THEN COALESCE(cl.total_received, 0) ELSE COALESCE(cl.invoice_total, 0) END) AS received_on_inv
     FROM customer_ledgers cl
     LEFT JOIN sale_invoices si ON si.id = cl.sale_invoice_id
     WHERE cl.customer_id IS NOT NULL AND cl.entry_type IN ('invoice', 'manual')
       AND (cl.sale_invoice_id IS NULL OR si.status IS NULL OR si.status != 'reversed')${notIn}
     GROUP BY cl.customer_id`,
    walkIds
  );
  const [payRows] = await conn.query(
    `SELECT cl.customer_id, SUM(CASE WHEN cl.money_direction = 'paid' THEN -GREATEST(0, COALESCE(cl.credited_amount, 0) - COALESCE(pay.allocated_amount, 0)) ELSE GREATEST(0, COALESCE(cl.credited_amount, 0) - COALESCE(pay.allocated_amount, 0)) END) AS total_credited
     FROM customer_ledgers cl
     LEFT JOIN payments pay ON pay.id = cl.payment_id
     WHERE cl.customer_id IS NOT NULL AND cl.entry_type = 'payment'
       AND (pay.status IS NULL OR pay.status != 'reversed')${walkIds.length ? ` AND cl.customer_id NOT IN (${walkIds.map(() => '?').join(',')})` : ''}
     GROUP BY cl.customer_id`,
    walkIds
  );
  const credited = {};
  for (const p of payRows) credited[p.customer_id] = num(p.total_credited);
  const invByCustomer = new Map(invRows.map((inv) => [inv.customer_id, inv]));
  let total = 0;
  // Union: a customer whose only row is cash GIVEN to them (paid
  // direction, no invoice/manual row) still owes that amount.
  for (const customerId of new Set([...invByCustomer.keys(), ...Object.keys(credited).map(Number)])) {
    const inv = invByCustomer.get(customerId);
    const net = r2(((inv ? num(inv.total_inv) - num(inv.received_on_inv) : 0)) - (credited[customerId] || 0));
    if (net > 0) total = r2(total + net);
  }
  return total;
}

// SupplierLedger::getBulkSupplierNetBalances, summed over positive nets.
async function totalPayables(conn) {
  const [ledgerSup] = await conn.query('SELECT DISTINCT supplier_id FROM supplier_ledgers WHERE supplier_id IS NOT NULL');
  const [creditSup] = await conn.query(
    `SELECT DISTINCT supplier_id FROM purchase_invoices WHERE invoice_type = 'credit' AND supplier_id IS NOT NULL AND (status IS NULL OR status != 'reversed')`
  );
  const supIds = [...new Set([...ledgerSup.map((r) => Number(r.supplier_id)), ...creditSup.map((r) => Number(r.supplier_id))])];
  if (!supIds.length) return 0;
  const inList = supIds.map(() => '?').join(',');
  const [rows] = await conn.query(
    `SELECT sl.*, pi.id AS pi_id, pi.total_amount AS pi_total, pi.total_paid AS pi_paid, pi.status AS pi_status
     FROM supplier_ledgers sl
     LEFT JOIN purchase_invoices pi ON pi.id = sl.purchase_invoice_id
     WHERE sl.supplier_id IN (${inList})`,
    supIds
  );
  const [unlinked] = await conn.query(
    `SELECT id, supplier_id, total_amount, total_paid FROM purchase_invoices
     WHERE supplier_id IN (${inList}) AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')`,
    supIds
  );
  const linkedInvIds = new Set(rows.filter((r) => r.purchase_invoice_id).map((r) => Number(r.purchase_invoice_id)));
  const unlinkedBySup = {};
  for (const u of unlinked) {
    if (linkedInvIds.has(Number(u.id))) continue;
    (unlinkedBySup[u.supplier_id] = unlinkedBySup[u.supplier_id] || []).push(u);
  }
  const allInvIds = [...linkedInvIds, ...unlinked.filter((u) => !linkedInvIds.has(Number(u.id))).map((u) => Number(u.id))];
  const allocated = {};
  if (allInvIds.length) {
    const [alloc] = await conn.query(
      `SELECT invoice_id, SUM(amount) AS s FROM payment_allocations WHERE invoice_type = 'purchase_invoice' AND invoice_id IN (${allInvIds.map(() => '?').join(',')}) GROUP BY invoice_id`,
      allInvIds
    );
    for (const a of alloc) allocated[a.invoice_id] = num(a.s);
  }
  const bySup = {};
  for (const r of rows) (bySup[r.supplier_id] = bySup[r.supplier_id] || []).push(r);
  let total = 0;
  for (const supId of supIds) {
    let totalInvoiced = 0, paidOnInvoice = 0, paymentsDebited = 0;
    for (const row of (bySup[supId] || [])) {
      if (row.entry_type === 'invoice' && row.pi_id) {
        if (row.pi_status === 'reversed') continue;
        const invTotal = num(row.pi_total !== null && row.pi_total !== undefined ? row.pi_total : row.invoice_total);
        const rawPaid = num(row.pi_paid !== null && row.pi_paid !== undefined ? row.pi_paid : row.total_paid);
        const paid = Math.max(0, Math.min(rawPaid - (allocated[row.pi_id] || 0), invTotal));
        totalInvoiced = r2(totalInvoiced + invTotal);
        paidOnInvoice = r2(paidOnInvoice + paid);
      } else if (['invoice', 'manual'].includes(row.entry_type)) {
        const invTotal = num(row.invoice_total);
        const paid = Math.min(num(row.total_paid), invTotal);
        totalInvoiced = r2(totalInvoiced + invTotal);
        paidOnInvoice = r2(paidOnInvoice + paid);
      } else if (row.entry_type === 'payment') {
        paymentsDebited = r2(paymentsDebited + num(row.debited_amount));
      }
    }
    for (const u of (unlinkedBySup[supId] || [])) {
      const uTotal = num(u.total_amount);
      const uPaid = Math.max(0, Math.min(num(u.total_paid) - (allocated[u.id] || 0), uTotal));
      totalInvoiced = r2(totalInvoiced + uTotal);
      paidOnInvoice = r2(paidOnInvoice + uPaid);
    }
    const net = r2((totalInvoiced - paidOnInvoice) - paymentsDebited);
    if (net > 0) total = r2(total + net);
  }
  return total;
}

// OPTIMIZATION: per-request memo for operational metrics. The overview
// handler needs the metrics twice (trial balance for the period, balance
// sheet from the year start) plus a cash-flow statement that re-runs the
// expenses query. The to-only pieces are identical across those calls, and
// the whole (from,to) result is identical when from matches (e.g. a
// full-year overview). The memo is exact because the overview is read-only
// within one request — no writes happen between the calls. Callers that
// pass no memo get today's behaviour (one fresh computation).
function createOpsMemo() {
  return { byRange: new Map(), byTo: new Map() };
}

// The to-only half of computeOperationalMetrics: treasury, receivables,
// payables, inventory valuation and the cumulative tax totals. Memoized by
// `to` within the request.
async function computeCumulativeMetrics(conn, to, memo) {
  if (memo && memo.byTo.has(to)) return memo.byTo.get(to);
  const [treasuryAccounts] = await conn.query('SELECT * FROM accounts WHERE is_active = 1 ORDER BY type, name');
  const totalCashAndBanks = r2(treasuryAccounts.reduce((a, x) => a + num(x.current_balance), 0));
  const accountsReceivable = await totalReceivables(conn);
  const accountsPayable = await totalPayables(conn);

  const [[invVal]] = await conn.query(
    `SELECT COALESCE(SUM(COALESCE(quantity, 0) * CASE WHEN COALESCE(avg_price, 0) > 0 THEN avg_price WHEN COALESCE(unit_purchase_price, 0) > 0 THEN unit_purchase_price WHEN COALESCE(pack_size, 0) > 0 THEN (pack_purchase_price / pack_size) ELSE 0 END), 0) AS v
     FROM products WHERE quantity > 0`
  );
  const inventoryValuation = r2(Math.max(0, num(invVal.v)));

  const [[cumSalesTax]] = await conn.query(
    "SELECT COALESCE(SUM(COALESCE(tax_amount, 0)), 0) AS v FROM sale_invoices WHERE date <= ? AND (status IS NULL OR status != 'reversed')",
    [to]
  );
  const [[cumSaleReturnTax]] = await conn.query(
    'SELECT COALESCE(SUM(COALESCE(tax_amount, 0)), 0) AS v FROM sale_returns WHERE date <= ?',
    [to]
  );
  // Input tax = legacy invoice tax + claimable per-item GST (non-
  // claimable GST/Further/FED are landed cost, already in inventory).
  const [[cumPurchaseTax]] = await conn.query(
    "SELECT COALESCE(SUM(COALESCE(tax_amount, 0) + COALESCE(gst_claimable_amount, 0)), 0) AS v FROM purchase_invoices WHERE posted_date <= ? AND (status IS NULL OR status != 'reversed')",
    [to]
  );
  const [[cumWht]] = await conn.query(
    "SELECT COALESCE(SUM(COALESCE(wht_amount, 0)), 0) AS v FROM purchase_invoices WHERE posted_date <= ? AND (status IS NULL OR status != 'reversed')",
    [to]
  );
  const [[cumPurchaseReturnTax]] = await conn.query(
    'SELECT COALESCE(SUM(COALESCE(tax_amount, 0)), 0) AS v FROM purchase_returns WHERE date <= ?',
    [endOfDayStr(to)]
  );
  // Advance tax 236H cumulative balances (ledger is source of truth):
  // receivable = paid on purchases net of purchase returns; payable =
  // collected on wholesale net of sale returns and FBR deposits. This
  // is a to-only figure, so it belongs in the cumulative half — it
  // previously lived in computeOperationalMetrics while this function
  // referenced the variables, so /accounting/overview 500'd with a
  // ReferenceError and the TB 1450/2300 rows could never populate.
  let advanceTaxReceivable = 0;
  let advanceTaxPayable = 0;
  if (await tableExists(conn, 'advance_tax_entries')) {
    const [[adv]] = await conn.query(
      `SELECT COALESCE(SUM(CASE WHEN direction = 'paid' THEN amount ELSE 0 END), 0) AS receivable,
              COALESCE(SUM(CASE WHEN direction = 'collected' THEN amount - COALESCE(deposited_amount, 0) ELSE 0 END), 0) AS payable
       FROM advance_tax_entries WHERE entry_date <= ?`, [to]);
    advanceTaxReceivable = r2(num(adv.receivable));
    advanceTaxPayable = r2(num(adv.payable));
  }
  const out = {
    treasury_accounts: treasuryAccounts.map((a) => accounts.serializeAccount(a)),
    cash_and_banks: totalCashAndBanks,
    accounts_receivable: accountsReceivable,
    accounts_payable: accountsPayable,
    inventory_valuation: inventoryValuation,
    output_tax_payable: r2(Math.max(0, num(cumSalesTax.v) - num(cumSaleReturnTax.v))),
    input_tax_receivable: r2(Math.max(0, num(cumPurchaseTax.v) - num(cumPurchaseReturnTax.v))),
    advance_tax_receivable: advanceTaxReceivable,
    advance_tax_payable: advanceTaxPayable,
    wht_payable: r2(Math.max(0, num(cumWht.v))),
  };
  if (memo) memo.byTo.set(to, out);
  return out;
}

async function computeOperationalMetrics(conn, from, to, memo) {
  const memoKey = from + '|' + to;
  if (memo && memo.byRange.has(memoKey)) return memo.byRange.get(memoKey);
  const cum = await computeCumulativeMetrics(conn, to, memo);

  const [[periodSales]] = await conn.query(
    `SELECT SUM(COALESCE(gross_amount, total - COALESCE(tax_amount, 0) + COALESCE(discount_amount, 0))) AS gross_sales,
            SUM(COALESCE(discount_amount, 0) + CASE WHEN gross_amount IS NULL THEN 0
              WHEN gross_amount - (total - COALESCE(tax_amount, 0)
                - CASE WHEN advance_tax_mode = 'charge' THEN COALESCE(advance_tax_amount, 0) ELSE 0 END
                + COALESCE(discount_amount, 0)) > 0
              THEN gross_amount - (total - COALESCE(tax_amount, 0)
                - CASE WHEN advance_tax_mode = 'charge' THEN COALESCE(advance_tax_amount, 0) ELSE 0 END
                + COALESCE(discount_amount, 0))
              ELSE 0 END) AS discount_amount,
            SUM(COALESCE(tax_amount, 0)) AS tax_amount,
            SUM(COALESCE(total, 0)) AS net_total
     FROM sale_invoices WHERE date BETWEEN ? AND ? AND (status IS NULL OR status != 'reversed')`,
    [from, endOfDayStr(to)]
  );
  const [[periodSaleReturns]] = await conn.query(
    `SELECT SUM(COALESCE(total, 0) - COALESCE(tax_amount, 0)) AS net_returns,
            SUM(COALESCE(tax_amount, 0)) AS tax_amount,
            SUM(COALESCE(total, 0)) AS total_returns
     FROM sale_returns WHERE date BETWEEN ? AND ?`,
    [from, endOfDayStr(to)]
  );
  const [[periodPurchases]] = await conn.query(
    `SELECT SUM(COALESCE(tax_amount, 0) + COALESCE(gst_claimable_amount, 0)) AS tax_amount, SUM(COALESCE(total_amount, 0)) AS total_amount
     FROM purchase_invoices WHERE posted_date BETWEEN ? AND ? AND (status IS NULL OR status != 'reversed')`,
    [from, endOfDayStr(to)]
  );
  const [[periodPurchaseReturnTax]] = await conn.query(
    'SELECT COALESCE(SUM(COALESCE(tax_amount, 0)), 0) AS v FROM purchase_returns WHERE date BETWEEN ? AND ?',
    [from, endOfDayStr(to)]
  );

  const [[cogsSales]] = await conn.query(
    `SELECT COALESCE(SUM((COALESCE(sii.quantity, 0) + COALESCE(sii.bonus, 0)) * COALESCE(sii.cost_price_snapshot, CASE WHEN p.avg_price IS NULL OR p.avg_price = 0 THEN COALESCE(p.unit_purchase_price, 0) ELSE p.avg_price END)), 0) AS v
     FROM sale_invoice_items sii
     JOIN sale_invoices si ON si.id = sii.sale_invoice_id
     JOIN products p ON p.id = sii.product_id
     WHERE si.date BETWEEN ? AND ? AND (si.status IS NULL OR si.status != 'reversed')`,
    [from, endOfDayStr(to)]
  );
  const [[cogsReturns]] = await conn.query(
    `SELECT COALESCE(SUM(COALESCE(sri.unit_return_quantity, 0) * COALESCE(sri.cost_price_snapshot, CASE WHEN p.avg_price IS NULL OR p.avg_price = 0 THEN COALESCE(p.unit_purchase_price, 0) ELSE p.avg_price END)), 0) AS v
     FROM sale_return_items sri
     JOIN sale_returns sr ON sr.id = sri.sale_return_id
     JOIN products p ON p.id = sri.product_id
     WHERE sr.date BETWEEN ? AND ?`,
    [from, endOfDayStr(to)]
  );
  const periodCogs = r2(Math.max(0, num(cogsSales.v) - num(cogsReturns.v)));

  // Inventory shrinkage: stock_disposals is not ported in the Node schema, so
  // only shrinkage write-off expenses count here.
  let periodShrinkage = 0;
  if (await tableExists(conn, 'expenses')) {
    const [[shrink]] = await conn.query(
      `SELECT COALESCE(SUM(e.amount), 0) AS v FROM expenses e
       JOIN expense_categories ec ON ec.id = e.expense_category_id
       WHERE e.date BETWEEN ? AND ? AND e.deleted_at IS NULL
         AND ec.code IN ('stock_disposal_writeoff', 'stock_shrinkage_writeoff')`,
      [from, endOfDayStr(to)]
    );
    periodShrinkage = r2(Math.max(0, num(shrink.v)));
  }

  let periodExpenses = 0;
  if (await tableExists(conn, 'expenses')) {
    const [[exp]] = await conn.query(
      `SELECT COALESCE(SUM(e.amount), 0) AS v FROM expenses e
       LEFT JOIN expense_categories ec ON ec.id = e.expense_category_id
       WHERE e.date BETWEEN ? AND ? AND e.deleted_at IS NULL
         AND (ec.code IS NULL OR ec.code NOT IN ('stock_disposal_writeoff', 'stock_shrinkage_writeoff'))`,
      [from, endOfDayStr(to)]
    );
    periodExpenses = r2(num(exp.v));
  }

  // Same key order as before the split (the overview response is compared
  // byte-for-byte in testing). Advance-tax balances come from the
  // cumulative half above (cum.advance_tax_*).
  const out = {
    treasury_accounts: cum.treasury_accounts,
    cash_and_banks: cum.cash_and_banks,
    accounts_receivable: cum.accounts_receivable,
    accounts_payable: cum.accounts_payable,
    inventory_valuation: cum.inventory_valuation,
    output_tax_payable: cum.output_tax_payable,
    input_tax_receivable: cum.input_tax_receivable,
    advance_tax_receivable: cum.advance_tax_receivable || 0,
    advance_tax_payable: cum.advance_tax_payable || 0,
    wht_payable: cum.wht_payable || 0,
    gross_sales: r2(periodSales.gross_sales),
    sales_discounts: r2(periodSales.discount_amount),
    sales_returns: r2(Math.max(0, num(periodSaleReturns.net_returns))),
    period_cogs: periodCogs,
    period_shrinkage: periodShrinkage,
    period_expenses: periodExpenses,
    period_output_tax: r2(num(periodSales.tax_amount) - num(periodSaleReturns.tax_amount)),
    period_input_tax: r2(num(periodPurchases.tax_amount) - num(periodPurchaseReturnTax.v)),
  };
  if (memo) memo.byRange.set(memoKey, out);
  return out;
}

async function getTrialBalance(conn, from, to, memo) {
  await ensureDefaults(conn);
  const ops = await computeOperationalMetrics(conn, from, to, memo);
  const [accountsList] = await conn.query('SELECT * FROM chart_of_accounts WHERE is_active = 1 ORDER BY code');
  const [manualRows] = await conn.query(
    `SELECT jel.chart_of_account_id,
            SUM(CASE WHEN je.account_id IS NOT NULL THEN 0 ELSE jel.debit END) AS unsynced_debit,
            SUM(CASE WHEN je.account_id IS NOT NULL THEN 0 ELSE jel.credit END) AS unsynced_credit,
            SUM(jel.debit) AS total_debit, SUM(jel.credit) AS total_credit
     FROM journal_entry_lines jel
     JOIN journal_entries je ON je.id = jel.journal_entry_id
     WHERE je.status = 'posted' AND je.entry_date <= ?
     GROUP BY jel.chart_of_account_id`,
    [to]
  );
  const manualTotals = {};
  for (const m of manualRows) manualTotals[m.chart_of_account_id] = m;

  const rows = [];
  let sumDebit = 0, sumCredit = 0, capitalRowIndex = null;
  for (const acc of accountsList) {
    const m = manualTotals[acc.id] || {};
    let manDebit = r2(m.total_debit), manCredit = r2(m.total_credit);
    const opening = r2(acc.opening_balance);
    let baseDebit = 0, baseCredit = 0;
    switch (acc.system_key) {
      case 'cash_and_banks': {
        const unsyncedDelta = r2(num(m.unsynced_debit) - num(m.unsynced_credit));
        const val = r2(ops.cash_and_banks + unsyncedDelta + opening);
        if (val >= 0) baseDebit = val; else baseCredit = Math.abs(val);
        manDebit = 0; manCredit = 0;
        break;
      }
      case 'accounts_receivable': baseDebit = r2(ops.accounts_receivable + opening); break;
      case 'merchandise_inventory': baseDebit = r2(ops.inventory_valuation + opening); break;
      case 'input_tax_receivable': baseDebit = r2(ops.input_tax_receivable + opening); break;
      case 'advance_tax_receivable': baseDebit = r2((ops.advance_tax_receivable || 0) + opening); break;
      case 'withholding_tax_payable': baseCredit = r2((ops.advance_tax_payable || 0) + (ops.wht_payable || 0) + opening); break;
      case 'accounts_payable': baseCredit = r2(ops.accounts_payable + opening); break;
      case 'output_tax_payable': baseCredit = r2(ops.output_tax_payable + opening); break;
      case 'gross_sales_revenue': baseCredit = r2(ops.gross_sales + opening); break;
      case 'sales_returns': baseDebit = r2(ops.sales_returns + opening); break;
      case 'sales_discounts': baseDebit = r2(ops.sales_discounts + opening); break;
      case 'cost_of_goods_sold': baseDebit = r2(ops.period_cogs + opening); break;
      case 'inventory_shrinkage': baseDebit = r2(ops.period_shrinkage + opening); break;
      case 'operating_expenses': baseDebit = r2(ops.period_expenses + opening); break;
      default:
        if (acc.normal_balance === 'debit') baseDebit = opening; else baseCredit = opening;
        break;
    }
    const net = r2((baseDebit + manDebit) - (baseCredit + manCredit));
    const rowDebit = net > 0 ? net : 0;
    const rowCredit = net < 0 ? Math.abs(net) : 0;
    if (acc.system_key === 'owners_capital') capitalRowIndex = rows.length;
    sumDebit = r2(sumDebit + rowDebit);
    sumCredit = r2(sumCredit + rowCredit);
    rows.push({
      id: acc.id, code: acc.code, name: acc.name, account_type: acc.account_type,
      sub_type: acc.sub_type, normal_balance: acc.normal_balance, system_key: acc.system_key,
      is_system: !!acc.is_system, opening_balance: opening,
      manual_debit: r2(m.total_debit), manual_credit: r2(m.total_credit),
      debit: rowDebit, credit: rowCredit,
      net_balance: rowDebit > 0 ? rowDebit : rowCredit,
      balance_side: rowDebit > 0 ? 'Dr' : (rowCredit > 0 ? 'Cr' : '—'),
    });
  }

  // Balance Opening Equity / Capital Reserve (3100) so single-entry historical
  // opening stock/treasury is automatically balanced in double-entry.
  if (capitalRowIndex !== null && Math.abs(sumDebit - sumCredit) > 0.001) {
    const diff = r2(sumDebit - sumCredit);
    const capRow = rows[capitalRowIndex];
    sumDebit = r2(sumDebit - capRow.debit);
    sumCredit = r2(sumCredit - capRow.credit);
    const currentCapNet = r2(capRow.credit - capRow.debit + diff);
    if (currentCapNet >= 0) {
      rows[capitalRowIndex].credit = currentCapNet;
      rows[capitalRowIndex].debit = 0;
      rows[capitalRowIndex].net_balance = currentCapNet;
      rows[capitalRowIndex].balance_side = currentCapNet > 0 ? 'Cr' : '—';
    } else {
      rows[capitalRowIndex].debit = Math.abs(currentCapNet);
      rows[capitalRowIndex].credit = 0;
      rows[capitalRowIndex].net_balance = Math.abs(currentCapNet);
      rows[capitalRowIndex].balance_side = 'Dr';
    }
    sumDebit = r2(sumDebit + rows[capitalRowIndex].debit);
    sumCredit = r2(sumCredit + rows[capitalRowIndex].credit);
  }

  const byClass = {
    asset: { debit: 0, credit: 0 }, liability: { debit: 0, credit: 0 },
    equity: { debit: 0, credit: 0 }, revenue: { debit: 0, credit: 0 }, expense: { debit: 0, credit: 0 },
  };
  for (const r of rows) {
    if (byClass[r.account_type]) {
      byClass[r.account_type].debit = r2(byClass[r.account_type].debit + r.debit);
      byClass[r.account_type].credit = r2(byClass[r.account_type].credit + r.credit);
    }
  }
  return {
    period: { from, to },
    rows, by_class: byClass,
    total_debit: sumDebit, total_credit: sumCredit,
    difference: r2(Math.abs(sumDebit - sumCredit)),
    is_balanced: Math.abs(sumDebit - sumCredit) < 0.01,
    _treasury_accounts: ops.treasury_accounts,
    _ops: ops, // internal carrier for the overview handler (cash flow reuse)
  };
}

async function getBalanceSheet(conn, asOf, memo) {
  const yearStart = asOf.slice(0, 4) + '-01-01';
  const tb = await getTrialBalance(conn, yearStart, asOf, memo);
  const treasuryAccounts = tb._treasury_accounts || [];
  const assets = [], liabilities = [], equity = [];
  let totalAssets = 0, totalLiabilities = 0, totalRevenue = 0, totalExpenses = 0;
  for (const row of tb.rows) {
    if (row.account_type === 'asset') {
      const amount = r2(row.debit - row.credit);
      totalAssets = r2(totalAssets + amount);
      assets.push({
        ...row, amount,
        sub_accounts: row.system_key === 'cash_and_banks'
          ? treasuryAccounts.map((a) => ({ id: a.id, name: a.name, type: a.type, balance: r2(a.current_balance) }))
          : [],
      });
    } else if (row.account_type === 'liability') {
      const amount = r2(row.credit - row.debit);
      totalLiabilities = r2(totalLiabilities + amount);
      liabilities.push({ ...row, amount });
    } else if (row.account_type === 'revenue') {
      totalRevenue = r2(totalRevenue + (row.credit - row.debit));
    } else if (row.account_type === 'expense') {
      totalExpenses = r2(totalExpenses + (row.debit - row.credit));
    } else if (row.account_type === 'equity') {
      equity.push({ ...row, amount: r2(row.credit - row.debit) });
    }
  }
  const periodNetIncome = r2(totalRevenue - totalExpenses);
  let totalEquity = 0;
  for (const eqRow of equity) {
    if (eqRow.system_key === 'retained_earnings') {
      eqRow.amount = r2(eqRow.amount + periodNetIncome);
      eqRow.includes_net_income = periodNetIncome;
    }
    totalEquity = r2(totalEquity + eqRow.amount);
  }
  const totalLiabilitiesAndEquity = r2(totalLiabilities + totalEquity);
  return {
    as_of: asOf,
    assets, liabilities, equity,
    total_assets: totalAssets,
    total_liabilities: totalLiabilities,
    period_net_income: periodNetIncome,
    total_equity: totalEquity,
    total_liabilities_and_equity: totalLiabilitiesAndEquity,
    is_balanced: Math.abs(totalAssets - totalLiabilitiesAndEquity) < 0.01,
  };
}

async function getCashFlowStatement(conn, from, to, ops) {
  // Stored total_receive INCLUDES non-money tender: loyalty points
  // redeemed and the insurer share of an insured bill. Cash flow is
  // money only, so both come off (the insurer share arrives later as
  // a claim payment, counted below; points never arrive as cash).
  const loyaltyExpr = await columnExists(conn, 'sale_invoices', 'loyalty_redeem_amount')
    ? 'COALESCE(loyalty_redeem_amount, 0)' : '0';
  const insurerExpr = await columnExists(conn, 'sale_invoices', 'insurance_insurer_amount')
    ? 'COALESCE(insurance_insurer_amount, 0)' : '0';
  const [[rawSales]] = await conn.query(
    `SELECT COALESCE(SUM(CASE WHEN COALESCE(invoice_type, 'debit') = 'debit' AND COALESCE(total_receive, 0) <= 0 THEN COALESCE(total, 0) ELSE COALESCE(total_receive, 0) END - ${loyaltyExpr} - ${insurerExpr}), 0) AS v
     FROM sale_invoices WHERE date BETWEEN ? AND ? AND (status IS NULL OR status != 'reversed')`,
    [from, endOfDayStr(to)]
  );
  let allocatedOnSales = 0;
  if (await tableExists(conn, 'payment_allocations')) {
    const [[a]] = await conn.query(
      `SELECT COALESCE(SUM(pa.amount), 0) AS v FROM payment_allocations pa
       JOIN sale_invoices si ON si.id = pa.invoice_id AND pa.invoice_type = 'sale_invoice'
       JOIN payments p ON p.id = pa.payment_id
       WHERE si.date BETWEEN ? AND ? AND (si.status IS NULL OR si.status != 'reversed') AND p.status = 'posted'`,
      [from, endOfDayStr(to)]
    );
    allocatedOnSales = num(a.v);
  }
  const cashOnSales = Math.max(0, r2(num(rawSales.v) - allocatedOnSales));
  const [[custPay]] = await conn.query(
    `SELECT COALESCE(SUM(amount), 0) AS v FROM payments
     WHERE party_type = 'customer' AND payment_date BETWEEN ? AND ? AND (status IS NULL OR status != 'reversed')
       AND (payment_method IS NULL OR payment_method != 'credit_note')
       AND (cheque_status IS NULL OR cheque_status = 'cleared')`,
    [from, endOfDayStr(to)]
  );
  const [[prRefunds]] = await conn.query(
    "SELECT COALESCE(SUM(total), 0) AS v FROM purchase_returns WHERE date BETWEEN ? AND ? AND settlement_mode = 'cash_refund'",
    [from, endOfDayStr(to)]
  );
  const [[rawPurch]] = await conn.query(
    `SELECT COALESCE(SUM(COALESCE(total_paid, 0)), 0) AS v FROM purchase_invoices
     WHERE posted_date BETWEEN ? AND ? AND (status IS NULL OR status != 'reversed')`,
    [from, endOfDayStr(to)]
  );
  let allocatedOnPurch = 0;
  if (await tableExists(conn, 'payment_allocations')) {
    const [[a]] = await conn.query(
      `SELECT COALESCE(SUM(pa.amount), 0) AS v FROM payment_allocations pa
       JOIN purchase_invoices pi ON pi.id = pa.invoice_id AND pa.invoice_type = 'purchase_invoice'
       JOIN payments p ON p.id = pa.payment_id
       WHERE pi.posted_date BETWEEN ? AND ? AND (pi.status IS NULL OR pi.status != 'reversed') AND p.status = 'posted'`,
      [from, endOfDayStr(to)]
    );
    allocatedOnPurch = num(a.v);
  }
  const cashOnPurchases = Math.max(0, r2(num(rawPurch.v) - allocatedOnPurch));
  const [[suppPay]] = await conn.query(
    `SELECT COALESCE(SUM(amount), 0) AS v FROM payments
     WHERE party_type = 'supplier' AND payment_date BETWEEN ? AND ? AND (status IS NULL OR status != 'reversed')
       AND (payment_method IS NULL OR payment_method != 'credit_note')
       AND (cheque_status IS NULL OR cheque_status = 'cleared')`,
    [from, endOfDayStr(to)]
  );
  // Actual cash refunded on a sale return is the goods total minus
  // the insurer claim reduction (patient co-pay only) and minus the
  // loyalty tender restored as points — neither leaves the drawer.
  const claimReductionExpr = await columnExists(conn, 'sale_returns', 'insurance_claim_reduction')
    ? 'COALESCE(insurance_claim_reduction, 0)' : '0';
  const loyaltyRestoreExpr = await columnExists(conn, 'sale_returns', 'loyalty_restore_amount')
    ? 'COALESCE(loyalty_restore_amount, 0)' : '0';
  const [[srRefunds]] = await conn.query(
    `SELECT COALESCE(SUM(COALESCE(total, 0) - ${claimReductionExpr} - ${loyaltyRestoreExpr}), 0) AS v
     FROM sale_returns WHERE date BETWEEN ? AND ? AND settlement_mode = 'cash_refund'`,
    [from, endOfDayStr(to)]
  );
  // Insurance claim payments are operating cash in (the insurer share
  // excluded from cash_from_sales above); advance-tax deposits are
  // operating cash out (the collected 236H sat in sale receipts).
  let insuranceClaimPayments = 0;
  if (await tableExists(conn, 'insurance_claim_payments')) {
    const [[icp]] = await conn.query(
      'SELECT COALESCE(SUM(amount), 0) AS v FROM insurance_claim_payments WHERE payment_date BETWEEN ? AND ?',
      [from, endOfDayStr(to)]
    );
    insuranceClaimPayments = r2(num(icp.v));
  }
  let advanceTaxDeposits = 0;
  if (await tableExists(conn, 'advance_tax_deposits')) {
    const [[atd]] = await conn.query(
      'SELECT COALESCE(SUM(amount), 0) AS v FROM advance_tax_deposits WHERE deposit_date BETWEEN ? AND ?',
      [from, endOfDayStr(to)]
    );
    advanceTaxDeposits = r2(num(atd.v));
  }
  let operatingExpensesPaid = 0;
  if (ops) {
    // OPTIMIZATION: the overview handler already computed this exact query
    // (same range, same exclusions) as period_expenses — reuse it.
    operatingExpensesPaid = num(ops.period_expenses);
  } else if (await tableExists(conn, 'expenses')) {
    const [[e]] = await conn.query(
      `SELECT COALESCE(SUM(e.amount), 0) AS v FROM expenses e
       LEFT JOIN expense_categories ec ON ec.id = e.expense_category_id
       WHERE e.date BETWEEN ? AND ? AND e.deleted_at IS NULL
         AND (ec.code IS NULL OR ec.code NOT IN ('stock_disposal_writeoff', 'stock_shrinkage_writeoff'))`,
      [from, endOfDayStr(to)]
    );
    operatingExpensesPaid = num(e.v);
  }
  const [[investing]] = await conn.query(
    `SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS v FROM journal_entry_lines jel
     JOIN journal_entries je ON je.id = jel.journal_entry_id
     JOIN chart_of_accounts coa ON coa.id = jel.chart_of_account_id
     WHERE je.status = 'posted' AND je.entry_date BETWEEN ? AND ? AND coa.sub_type = 'fixed_asset'`,
    [from, endOfDayStr(to)]
  );
  const [[capital]] = await conn.query(
    `SELECT COALESCE(SUM(jel.credit - jel.debit), 0) AS v FROM journal_entry_lines jel
     JOIN journal_entries je ON je.id = jel.journal_entry_id
     JOIN chart_of_accounts coa ON coa.id = jel.chart_of_account_id
     WHERE je.status = 'posted' AND je.entry_date BETWEEN ? AND ? AND coa.system_key = 'owners_capital'`,
    [from, endOfDayStr(to)]
  );
  const [[drawings]] = await conn.query(
    `SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS v FROM journal_entry_lines jel
     JOIN journal_entries je ON je.id = jel.journal_entry_id
     JOIN chart_of_accounts coa ON coa.id = jel.chart_of_account_id
     WHERE je.status = 'posted' AND je.entry_date BETWEEN ? AND ? AND coa.system_key = 'owners_drawings'`,
    [from, endOfDayStr(to)]
  );
  const totalOperatingIn = r2(cashOnSales + num(custPay.v) + num(prRefunds.v) + insuranceClaimPayments);
  const totalOperatingOut = r2(cashOnPurchases + num(suppPay.v) + num(srRefunds.v) + operatingExpensesPaid + advanceTaxDeposits);
  const netOperatingCashFlow = r2(totalOperatingIn - totalOperatingOut);
  const netInvestingCashFlow = r2(-num(investing.v));
  const netFinancingCashFlow = r2(num(capital.v) - num(drawings.v));
  const netCashChange = r2(netOperatingCashFlow + netInvestingCashFlow + netFinancingCashFlow);
  const [[closing]] = await conn.query('SELECT COALESCE(SUM(current_balance), 0) AS v FROM accounts WHERE is_active = 1');
  return {
    period: { from, to },
    operating: {
      cash_from_sales: r2(cashOnSales),
      customer_payment_vouchers: r2(custPay.v),
      purchase_return_refunds: r2(prRefunds.v),
      insurance_claim_payments: insuranceClaimPayments,
      cash_paid_for_purchases: r2(cashOnPurchases),
      supplier_payment_vouchers: r2(suppPay.v),
      sale_return_refunds: r2(srRefunds.v),
      operating_expenses_paid: r2(operatingExpensesPaid),
      advance_tax_deposits: advanceTaxDeposits,
      net_operating_cash_flow: netOperatingCashFlow,
    },
    investing: {
      fixed_asset_acquisitions: r2(investing.v),
      net_investing_cash_flow: netInvestingCashFlow,
    },
    financing: {
      owner_capital_contributions: r2(capital.v),
      owner_drawings: r2(drawings.v),
      net_financing_cash_flow: netFinancingCashFlow,
    },
    net_cash_change: netCashChange,
    closing_cash_and_bank: r2(closing.v),
  };
}

// ---- Routes ----

// GET /api/accounting/overview
router.get('/accounting/overview', requirePerm('account.view', 'report.net-profit.view'), async (req, res, next) => {
  try {
    // SQ3-BUG-03: invalid from/to were silently sliced and echoed (the period
    // showed garbage like {from:"alsobad", to:"banana"}). 422 like the reports
    // router; absent params still default as before.
    for (const key of ['from', 'to']) {
      const v = req.query[key];
      if (v !== undefined && String(v).trim() !== '' && !isDateStr(String(v).trim())) {
        return validationError(res, { [key]: ['Invalid date format (expected YYYY-MM-DD).'] });
      }
    }
    let from = String(req.query.from || monthStartStr()).slice(0, 10);
    let to = String(req.query.to || todayStr()).slice(0, 10);
    if (from > to) [from, to] = [to, from];
    const source = req.query.source || 'all';
    const q = req.query.q || '';
    // OPTIMIZATION: one ops memo for the whole overview — the trial balance
    // and the balance sheet share the to-only metrics (and the whole result
    // when from matches, e.g. a full-year overview), and the cash flow
    // reuses the period expenses instead of re-querying them.
    const opsMemo = createOpsMemo();
    const trialBalance = await getTrialBalance(pool, from, to, opsMemo);
    const balanceSheet = await getBalanceSheet(pool, to, opsMemo);
    const cashFlow = await getCashFlowStatement(pool, from, to, trialBalance._ops);
    const generalLedger = await getGeneralLedger(pool, { from, to, source, q });
    const chartOfAccounts = await getChartOfAccounts(pool, false);
    const taxRates = await getTaxRates(pool, false);
    // _treasury_accounts and _ops are internal carriers for the balance
    // sheet and the cash flow; strip them.
    delete trialBalance._treasury_accounts;
    delete trialBalance._ops;
    res.json({
      period: { from, to },
      trial_balance: trialBalance,
      balance_sheet: balanceSheet,
      cash_flow: cashFlow,
      general_ledger: generalLedger,
      chart_of_accounts: chartOfAccounts,
      tax_rates: taxRates,
    });
  } catch (e) { next(e); }
});

// GET /api/accounting/chart-of-accounts
router.get('/accounting/chart-of-accounts', requirePerm('account.view', 'report.net-profit.view'), async (req, res, next) => {
  try {
    const list = await getChartOfAccounts(pool, req.query.active_only === 'true' || req.query.active_only === '1');
    // SQ3-BUG-04: ?search= was silently ignored (full list returned). Filter
    // by name or code, same convention as the other list endpoints.
    const search = String(req.query.search || req.query.q || '').trim().toLowerCase();
    res.json(search ? list.filter((a) => String(a.name || '').toLowerCase().includes(search) || String(a.code || '').toLowerCase().includes(search)) : list);
  } catch (e) { next(e); }
});

// POST /api/accounting/chart-of-accounts
router.post('/accounting/chart-of-accounts', requirePerm('account.create', 'account.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const errors = {};
    if (!b.code || !String(b.code).trim()) errors.code = ['The code field is required.'];
    if (!b.name || !String(b.name).trim()) errors.name = ['The name field is required.'];
    if (!['asset', 'liability', 'equity', 'revenue', 'expense'].includes(b.account_type)) errors.account_type = ['The selected account type is invalid.'];
    if (b.normal_balance && !['debit', 'credit'].includes(b.normal_balance)) errors.normal_balance = ['The selected normal balance is invalid.'];
    if (b.code) {
      const [[dup]] = await pool.query('SELECT id FROM chart_of_accounts WHERE code = ? LIMIT 1', [String(b.code).trim().toUpperCase()]);
      if (dup) errors.code = ['The code has already been taken.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    if (await checkStringLengths(res, 'chart_of_accounts', { code: b.code, name: b.name, description: b.description })) return;
    const normalBalance = b.normal_balance || (['asset', 'expense'].includes(b.account_type) ? 'debit' : 'credit');
    const [ins] = await pool.query(
      `INSERT INTO chart_of_accounts (code, name, account_type, sub_type, normal_balance, opening_balance, is_system, is_active, description)
       VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?)`,
      [String(b.code).trim().toUpperCase(), String(b.name).trim(), b.account_type,
       b.sub_type || b.account_type, normalBalance, r2(b.opening_balance || 0), b.description || null]
    );
    const [[row]] = await pool.query('SELECT * FROM chart_of_accounts WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(serialize(boolify({ ...row }, ['is_system', 'is_active'])));
  } catch (e) { next(e); }
});

// PUT /api/accounting/chart-of-accounts/:id
router.put('/accounting/chart-of-accounts/:id', requirePerm('account.update', 'account.create'), async (req, res, next) => {
  try {
    const [[row]] = await pool.query('SELECT * FROM chart_of_accounts WHERE id = ? LIMIT 1', [req.params.id]);
    if (!row) return res.status(404).json({ message: 'Not found' });
    const b = req.body || {};
    const errors = {};
    if (!b.code || !String(b.code).trim()) errors.code = ['The code field is required.'];
    if (!b.name || !String(b.name).trim()) errors.name = ['The name field is required.'];
    if (b.code) {
      const [[dup]] = await pool.query('SELECT id FROM chart_of_accounts WHERE code = ? AND id != ? LIMIT 1', [String(b.code).trim().toUpperCase(), req.params.id]);
      if (dup) errors.code = ['The code has already been taken.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    if (await checkStringLengths(res, 'chart_of_accounts', { code: b.code, name: b.name, description: b.description })) return;
    await pool.query(
      'UPDATE chart_of_accounts SET code = ?, name = ?, opening_balance = ?, is_active = ?, description = ? WHERE id = ?',
      [String(b.code).trim().toUpperCase(), String(b.name).trim(),
       b.opening_balance !== undefined ? r2(b.opening_balance) : row.opening_balance,
       b.is_active !== undefined ? (b.is_active ? 1 : 0) : row.is_active,
       b.description !== undefined ? (b.description || null) : row.description,
       req.params.id]
    );
    const [[updated]] = await pool.query('SELECT * FROM chart_of_accounts WHERE id = ? LIMIT 1', [req.params.id]);
    res.json(serialize(boolify({ ...updated }, ['is_system', 'is_active'])));
  } catch (e) { next(e); }
});

// GET /api/accounting/journal-entries (general ledger stream)
router.get('/accounting/journal-entries', requirePerm('account.view', 'report.net-profit.view'), async (req, res, next) => {
  try {
    // SQ3-BUG-03 (same class as overview): invalid from/to were silently used.
    for (const key of ['from', 'to']) {
      const v = req.query[key];
      if (v !== undefined && String(v).trim() !== '' && !isDateStr(String(v).trim())) {
        return validationError(res, { [key]: ['Invalid date format (expected YYYY-MM-DD).'] });
      }
    }
    let from = String(req.query.from || monthStartStr()).slice(0, 10);
    let to = String(req.query.to || todayStr()).slice(0, 10);
    if (from > to) [from, to] = [to, from];
    res.json(await getGeneralLedger(pool, { from, to, source: req.query.source || 'all', q: req.query.q || '' }));
  } catch (e) { next(e); }
});

// POST /api/accounting/journal-entries
router.post('/accounting/journal-entries', requirePerm('account.create', 'account.update', 'payment.create', 'expense.create'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const errors = {};
    if (!b.entry_date) errors.entry_date = ['The entry date field is required.'];
    // SQ12 sweep: presence-only check stored any string verbatim (sliced
    // to 10 chars by createJournalEntryTx), so 2026-02-30 became a real
    // journal date. Same strict calendar contract (local isDateStr, the
    // SQ3-BUG-01 helper already in this file).
    else if (!isDateStr(String(b.entry_date).slice(0, 10))) errors.entry_date = ['The entry date is not a valid date.'];
    if (!b.description || !String(b.description).trim()) errors.description = ['The description field is required.'];
    if (!Array.isArray(b.lines) || b.lines.length < 2) errors.lines = ['The lines field is required and must contain at least 2 items.'];
    if (Array.isArray(b.lines)) {
      b.lines.forEach((l, i) => {
        if (!l || !l.chart_of_account_id) errors[`lines.${i}.chart_of_account_id`] = [`The lines.${i}.chart of account id field is required.`];
        if (l && l.debit !== undefined && l.debit !== null && Number(l.debit) < 0) errors[`lines.${i}.debit`] = [`The lines.${i}.debit must be at least 0.`];
        if (l && l.credit !== undefined && l.credit !== null && Number(l.credit) < 0) errors[`lines.${i}.credit`] = [`The lines.${i}.credit must be at least 0.`];
      });
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    // R15-BUG-05: per-column lengths (shared validator, R13-BUG-03). The
    // header and line `description` columns have DIFFERENT limits (500 vs
    // 300), so they are checked against their own tables. Without this,
    // overlong fields 500'd with raw MySQL errors.
    if (await checkStringLengths(res, 'journal_entries', {
      description: b.description, entry_number: b.entry_number,
      reference_number: b.reference_number, reference_type: b.reference_type,
    })) return;
    if (Array.isArray(b.lines)) {
      for (const l of b.lines) {
        if (await checkStringLengths(res, 'journal_entry_lines', {
          description: l?.description, party_type: l?.party_type,
        })) return;
      }
    }
    // R16-BUG-02: pre-check entry_number uniqueness (same pattern as
    // stock-adjustments posted_number and CoA code) — the unique constraint
    // was the only guard, so a duplicate 500'd with a raw MySQL error.
    if (b.entry_number && String(b.entry_number).trim() !== '') {
      const [[dup]] = await pool.query('SELECT id FROM journal_entries WHERE entry_number = ? LIMIT 1', [String(b.entry_number).trim()]);
      if (dup) return validationError(res, { entry_number: ['The entry number has already been taken.'] });
    }
    const id = await withTx(async (conn) => createJournalEntryTx(conn, b, req.user.id));
    const entry = await loadJournalEntry(pool, id);
    res.status(201).json({ message: `Journal Voucher ${entry.entry_number} posted successfully.`, entry });
  } catch (e) {
    if (e.status === 422) return validationError(res, { [e.field || 'lines']: [e.message] });
    // Race fallback: a concurrent duplicate that passed the pre-check still
    // hits the unique constraint — convert it to the same 422 (pattern from
    // purchaseInvoices.js).
    if (e.code === 'ER_DUP_ENTRY') return validationError(res, { entry_number: ['The entry number has already been taken.'] });
    next(e);
  }
});

// POST /api/accounting/journal-entries/:id/reverse
router.post('/accounting/journal-entries/:id/reverse', requirePerm('account.update', 'account.delete'), async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 3) {
      return validationError(res, { reason: ['The reason field is required and must be at least 3 characters.'] });
    }
    // R15-BUG-05: reversal_reason is varchar(500); a 501-char reason 500'd.
    if (await checkStringLengths(res, 'journal_entries', { reversal_reason: reason })) return;
    const [[row]] = await pool.query('SELECT * FROM journal_entries WHERE id = ? LIMIT 1', [req.params.id]);
    if (!row) return res.status(404).json({ message: 'Not found' });
    const id = await withTx(async (conn) => reverseJournalEntryTx(conn, row, reason, req.user.id));
    const entry = await loadJournalEntry(pool, id);
    res.json({ message: `Journal Voucher ${entry.entry_number} reversed.`, entry });
  } catch (e) {
    if (e.status === 422) return validationError(res, { [e.field || 'status']: [e.message] });
    next(e);
  }
});

// GET /api/accounting/tax-rates
router.get('/accounting/tax-rates', requirePerm('account.view', 'tax.view', 'report.net-profit.view', 'report.tax-return.view', 'sale-invoice.view', 'sale-invoice.create', 'purchase-invoice.view', 'purchase-invoice.create', 'barcode-pos.view', 'barcode-pos.create'), async (req, res, next) => {
  try {
    res.json(await getTaxRates(pool, req.query.active_only === 'true' || req.query.active_only === '1', req.query.search || ''));
  } catch (e) { next(e); }
});

// POST /api/accounting/tax-rates
router.post('/accounting/tax-rates', requirePerm('account.create', 'account.update'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const errors = {};
    if (!b.name || !String(b.name).trim()) errors.name = ['The name field is required.'];
    if (!b.code || !String(b.code).trim()) errors.code = ['The code field is required.'];
    if (b.rate === undefined || b.rate === null || b.rate === '' || Number(b.rate) < 0 || Number(b.rate) > 100) {
      errors.rate = ['The rate field is required and must be between 0 and 100.'];
    }
    if (!['both', 'sales', 'purchase', 'withholding'].includes(b.type)) errors.type = ['The selected type is invalid.'];
    if (b.code) {
      const [[dup]] = await pool.query('SELECT id FROM tax_rates WHERE code = ? LIMIT 1', [String(b.code).trim().toUpperCase()]);
      if (dup) errors.code = ['The code has already been taken.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    if (await checkStringLengths(res, 'tax_rates', { name: b.name, code: b.code, description: b.description })) return;
    const isDefault = !!(b.is_default === true || b.is_default === 'true' || b.is_default === 1 || b.is_default === '1');
    if (isDefault) await pool.query('UPDATE tax_rates SET is_default = 0');
    const [ins] = await pool.query(
      'INSERT INTO tax_rates (name, code, rate, type, is_default, is_active, description) VALUES (?, ?, ?, ?, ?, 1, ?)',
      [String(b.name).trim(), String(b.code).trim().toUpperCase(), r2(b.rate), b.type, isDefault ? 1 : 0, b.description || null]
    );
    const [[row]] = await pool.query('SELECT * FROM tax_rates WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(serialize(boolify({ ...row }, ['is_default', 'is_active'])));
  } catch (e) { next(e); }
});

// PUT /api/accounting/tax-rates/:id
router.put('/accounting/tax-rates/:id', requirePerm('account.update', 'account.create'), async (req, res, next) => {
  try {
    const [[row]] = await pool.query('SELECT * FROM tax_rates WHERE id = ? LIMIT 1', [req.params.id]);
    if (!row) return res.status(404).json({ message: 'Not found' });
    const b = req.body || {};
    const errors = {};
    if (!b.name || !String(b.name).trim()) errors.name = ['The name field is required.'];
    if (!b.code || !String(b.code).trim()) errors.code = ['The code field is required.'];
    if (b.rate === undefined || b.rate === null || b.rate === '' || Number(b.rate) < 0 || Number(b.rate) > 100) {
      errors.rate = ['The rate field is required and must be between 0 and 100.'];
    }
    if (!['both', 'sales', 'purchase', 'withholding'].includes(b.type)) errors.type = ['The selected type is invalid.'];
    if (b.code) {
      const [[dup]] = await pool.query('SELECT id FROM tax_rates WHERE code = ? AND id != ? LIMIT 1', [String(b.code).trim().toUpperCase(), req.params.id]);
      if (dup) errors.code = ['The code has already been taken.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    if (await checkStringLengths(res, 'tax_rates', { name: b.name, code: b.code, description: b.description })) return;
    const isDefault = b.is_default !== undefined
      ? !!(b.is_default === true || b.is_default === 'true' || b.is_default === 1 || b.is_default === '1')
      : !!row.is_default;
    if (isDefault) await pool.query('UPDATE tax_rates SET is_default = 0 WHERE id != ?', [req.params.id]);
    await pool.query(
      'UPDATE tax_rates SET name = ?, code = ?, rate = ?, type = ?, is_default = ?, is_active = ?, description = ? WHERE id = ?',
      [String(b.name).trim(), String(b.code).trim().toUpperCase(), r2(b.rate), b.type,
       isDefault ? 1 : 0, b.is_active !== undefined ? (b.is_active ? 1 : 0) : row.is_active,
       b.description !== undefined ? (b.description || null) : row.description, req.params.id]
    );
    const [[updated]] = await pool.query('SELECT * FROM tax_rates WHERE id = ? LIMIT 1', [req.params.id]);
    res.json(serialize(boolify({ ...updated }, ['is_default', 'is_active'])));
  } catch (e) { next(e); }
});

// DELETE /api/accounting/tax-rates/:id
router.delete('/accounting/tax-rates/:id', requirePerm('account.delete', 'account.update'), async (req, res, next) => {
  try {
    const [[row]] = await pool.query('SELECT * FROM tax_rates WHERE id = ? LIMIT 1', [req.params.id]);
    if (!row) return res.status(404).json({ message: 'Not found' });
    await pool.query('DELETE FROM tax_rates WHERE id = ?', [req.params.id]);
    res.json({ message: 'Tax rate deleted.' });
  } catch (e) { next(e); }
});

module.exports = router;

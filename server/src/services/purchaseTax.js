// Per-item purchase taxes (2026-12-22): each purchase line carries its
// own tax snapshot, auto-filled by the frontend from the product's tax
// profile (products.tax_*) and editable per row — different products on
// one supplier bill carry different taxes, never one invoice-wide rate.
//
// Money contract (server-authoritative; client amounts are never
// trusted when a rate is sent):
//   base      = line net after item discount, less its pro-rata share
//               of the bill discount (paisa-exact allocation, shares
//               sum to the bill discount to the paisa)
//   amount    = r2(base * rate / 100) per tax, rate validated 0-100
//   payable   = goods after bill discount
//               + GST + Further + FED + Advance - WHT
//               (+ legacy invoice-level tax ONLY when no per-item tax
//               is present, so the two never double-count)
//   landed    = base + (GST when not claimable) + Further + FED
//               Advance tax is a receivable and WHT is withheld from
//               the supplier — neither is stock cost/Avg Cost.
//               Claimable GST is an input-tax receivable, also not
//               cost. Margin (invoiceCalc) deducts Advance/unit once.
//   avg_price = landed / (paid + bonus units)
// Per-item Advance tax sums into the existing invoice-level
// advance_tax_amount / 236H ledger flow (see purchaseInvoices
// prepareAdvanceTaxPurchase) — it is not added twice.
const { pool } = require('../db');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';

// Product tax profile (defaults for new purchase rows; editing the
// profile never rewrites saved purchase snapshots).
const PRODUCT_TAX_FIELDS = [
  'tax_gst_rate', 'tax_further_rate', 'tax_adv_rate', 'tax_fed_rate',
  'tax_wht_rate', 'tax_gst_claimable',
];
const PRODUCT_TAX_RATE_FIELDS = PRODUCT_TAX_FIELDS.filter((f) => f.endsWith('_rate'));

// Purchase item snapshot: rate + server-computed amount per tax.
const ITEM_TAXES = [
  { key: 'gst', rateField: 'gst_rate', amountField: 'gst_amount' },
  { key: 'further', rateField: 'further_rate', amountField: 'further_amount' },
  { key: 'adv', rateField: 'adv_tax_rate', amountField: 'adv_tax_amount' },
  { key: 'fed', rateField: 'fed_rate', amountField: 'fed_amount' },
  { key: 'wht', rateField: 'wht_rate', amountField: 'wht_amount' },
];
const ITEM_TAX_FIELDS = [
  ...ITEM_TAXES.flatMap((t) => [t.rateField, t.amountField]),
  'gst_claimable',
];
// Invoice-level totals persisted on purchase_invoices. The per-item
// Advance sum lives in the existing advance_tax_amount column (236H
// flow), so there is deliberately no adv_tax_amount invoice column.
const INVOICE_TAX_TOTAL_FIELDS = [
  'gst_amount', 'gst_claimable_amount', 'further_amount', 'fed_amount',
  'wht_amount',
];

const PRODUCT_COLUMNS = [
  ['tax_gst_rate', 'DECIMAL(7,4) NOT NULL DEFAULT 0'],
  ['tax_further_rate', 'DECIMAL(7,4) NOT NULL DEFAULT 0'],
  ['tax_adv_rate', 'DECIMAL(7,4) NOT NULL DEFAULT 0'],
  ['tax_fed_rate', 'DECIMAL(7,4) NOT NULL DEFAULT 0'],
  ['tax_wht_rate', 'DECIMAL(7,4) NOT NULL DEFAULT 0'],
  ['tax_gst_claimable', 'TINYINT(1) NOT NULL DEFAULT 0'],
];
const ITEM_COLUMNS = [
  ['gst_rate', 'DECIMAL(7,4) NOT NULL DEFAULT 0'],
  ['gst_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['gst_claimable', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['further_rate', 'DECIMAL(7,4) NOT NULL DEFAULT 0'],
  ['further_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['adv_tax_rate', 'DECIMAL(7,4) NOT NULL DEFAULT 0'],
  ['adv_tax_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['fed_rate', 'DECIMAL(7,4) NOT NULL DEFAULT 0'],
  ['fed_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
  ['wht_rate', 'DECIMAL(7,4) NOT NULL DEFAULT 0'],
  ['wht_amount', 'DECIMAL(15,2) NOT NULL DEFAULT 0'],
];
const INVOICE_COLUMNS = INVOICE_TAX_TOTAL_FIELDS.map(
  (f) => [f, 'DECIMAL(15,2) NOT NULL DEFAULT 0']);

let schemaReady = null;
// Runtime ensure for DBs the migrator has not touched yet (advance-tax
// / money_direction pattern). MUST run outside a transaction: MySQL
// DDL implicit-commits.
function ensurePurchaseTaxSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      const addColumns = async (table, cols) => {
        const [existing] = await pool.query(`SHOW COLUMNS FROM ${table}`);
        const have = new Set(existing.map((c) => c.Field));
        for (const [col, def] of cols) {
          if (!have.has(col)) {
            const sqlDef = isSqlite
              ? def.replace('TINYINT(1)', 'INTEGER')
                .replace(/DECIMAL\((\d+),(\d+)\)/g, 'NUMERIC($1,$2)')
              : def;
            try { await pool.query(`ALTER TABLE ${table} ADD COLUMN \`${col}\` ${sqlDef}`); }
            catch (_) { /* concurrent ensure: migrator is the backstop */ }
          }
        }
      };
      await addColumns('products', PRODUCT_COLUMNS);
      await addColumns('purchase_invoice_items', ITEM_COLUMNS);
      await addColumns('purchase_invoices', INVOICE_COLUMNS);
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

function taxFail(errors) {
  const e = new Error('The given data was invalid.');
  e.status = 422;
  e.body = { message: e.message, errors };
  throw e;
}

const isAbsent = (v) => v === undefined || v === null || v === '';

// Validate one tax rate: absent = 0; otherwise a finite number 0-100.
// Booleans are rejected (Number(true) === 1 would silently invent a
// 1% tax). Returns { rate, present }.
function parseTaxRate(value, fieldLabel) {
  if (isAbsent(value)) return { rate: 0, present: false };
  const n = typeof value === 'boolean' ? NaN : Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    taxFail({ [fieldLabel]: [`The ${fieldLabel.split('.').pop().replace(/_/g, ' ')} must be a number between 0 and 100.`] });
  }
  return { rate: r4(n), present: true };
}

// Validate a client-sent tax amount (only used when no rate was sent,
// see applyPurchaseItemTaxes). Absent = null.
function parseTaxAmount(value, fieldLabel) {
  if (isAbsent(value)) return null;
  const n = typeof value === 'boolean' ? NaN : Number(value);
  if (!Number.isFinite(n) || n < 0) {
    taxFail({ [fieldLabel]: [`The ${fieldLabel.split('.').pop().replace(/_/g, ' ')} must be a non-negative number.`] });
  }
  return r2(n);
}

// gst_claimable / tax_gst_claimable: absent = 0 (GST stays in landed
// cost until the row/profile explicitly marks it claimable).
function parseClaimable(value, fieldLabel) {
  if (isAbsent(value)) return 0;
  if (value === true || value === 1 || value === '1' || value === 'true') return 1;
  if (value === false || value === 0 || value === '0' || value === 'false') return 0;
  taxFail({ [fieldLabel]: ['The gst claimable field must be true or false.'] });
  return 0;
}

// Validate + normalize a product tax profile from a product
// create/update body. `existing` (update) preserves fields the body
// omits, exactly like the other product fields; create defaults 0.
// Returns { field: value } for every profile field, or throws 422.
function normalizeProductTaxProfile(body, existing = null) {
  const out = {};
  for (const f of PRODUCT_TAX_RATE_FIELDS) {
    if (body && body[f] !== undefined) {
      out[f] = parseTaxRate(body[f], f).rate;
    } else {
      out[f] = existing ? r4(Number(existing[f]) || 0) : 0;
    }
  }
  if (body && body.tax_gst_claimable !== undefined) {
    out.tax_gst_claimable = parseClaimable(body.tax_gst_claimable, 'tax_gst_claimable');
  } else {
    out.tax_gst_claimable = existing ? (Number(existing.tax_gst_claimable) ? 1 : 0) : 0;
  }
  return out;
}

// Pro-rata bill-discount shares in whole paisa (largest remainder):
// shares sum to the bill discount exactly, each within a paisa of its
// exact pro-rata share. Weights are the line nets (sub_total).
function allocateBillDiscount(items, rowsTotal, billDiscAmt) {
  const shares = items.map(() => 0);
  const discPaisa = Math.round(r2(billDiscAmt) * 100);
  if (!(discPaisa > 0) || !(rowsTotal > 0)) return shares;
  const exact = items.map((it) => (discPaisa * Math.max(0, Number(it.sub_total) || 0)) / rowsTotal);
  let assigned = 0;
  exact.forEach((x, i) => { shares[i] = Math.floor(x); assigned += shares[i]; });
  const byRemainder = exact
    .map((x, i) => ({ i, rem: x - Math.floor(x) }))
    .sort((a, b) => (b.rem - a.rem) || (a.i - b.i));
  for (let k = 0; assigned < discPaisa && k < byRemainder.length; k++, assigned++) {
    shares[byRemainder[k].i] += 1;
  }
  return shares.map((p) => p / 100);
}

// Apply per-item taxes to calculated purchase lines (sub_total already
// = line net after item discount). Mutates each line: tax rate/amount
// snapshot fields, gst_claimable, tax_base, landed_cost and avg_price
// (landed over paid + bonus). Returns invoice tax totals:
//   { gst_amount, gst_claimable_amount, further_amount,
//     adv_tax_amount, adv_tax_base_amount, fed_amount, wht_amount,
//     has_item_taxes }
// has_item_taxes = any per-item tax amount > 0 (the legacy-tax
// suppression trigger; all-zero/absent keeps legacy behaviour).
function applyPurchaseItemTaxes(items, rowsTotal, billDiscAmt) {
  const shares = allocateBillDiscount(items, rowsTotal, billDiscAmt);
  const totals = {
    gst_amount: 0, gst_claimable_amount: 0, further_amount: 0,
    adv_tax_amount: 0, adv_tax_base_amount: 0, fed_amount: 0,
    wht_amount: 0, has_item_taxes: false,
  };
  items.forEach((it, idx) => {
    const base = r2(Math.max(0, (Number(it.sub_total) || 0) - shares[idx]));
    it.tax_base = base;
    it.bill_discount_share = shares[idx];
    it.gst_claimable = parseClaimable(it.gst_claimable, `items.${idx}.gst_claimable`);
    for (const tax of ITEM_TAXES) {
      const { rate, present } = parseTaxRate(it[tax.rateField], `items.${idx}.${tax.rateField}`);
      const clientAmount = parseTaxAmount(it[tax.amountField], `items.${idx}.${tax.amountField}`);
      let amount;
      let finalRate = rate;
      if (present && clientAmount === 0 && rate > 0) {
        // Explicit zero amount clears a stale/profile rate: the
        // operator typed GST 0 on this row, so no GST is charged
        // even though a rate rode along in the payload.
        amount = 0;
        finalRate = 0;
      } else if (present) {
        // Rate sent (including an explicit 0): server computes.
        amount = r2((base * rate) / 100);
      } else if (clientAmount !== null && clientAmount > 0) {
        // Amount-only row (no rate key): keep the supplier-bill amount
        // exact and derive the snapshot rate from the base.
        amount = clientAmount;
        finalRate = base > 0 ? r4((amount / base) * 100) : 0;
        if (finalRate > 100) {
          taxFail({ [`items.${idx}.${tax.amountField}`]: [`The ${tax.amountField.replace(/_/g, ' ')} exceeds 100% of the line amount.`] });
        }
      } else {
        amount = 0;
      }
      it[tax.rateField] = finalRate;
      it[tax.amountField] = amount;
      if (amount > 0) totals.has_item_taxes = true;
    }
    totals.gst_amount = r2(totals.gst_amount + it.gst_amount);
    if (it.gst_claimable) {
      totals.gst_claimable_amount = r2(totals.gst_claimable_amount + it.gst_amount);
    }
    totals.further_amount = r2(totals.further_amount + it.further_amount);
    totals.adv_tax_amount = r2(totals.adv_tax_amount + it.adv_tax_amount);
    if (it.adv_tax_amount > 0) {
      totals.adv_tax_base_amount = r2(totals.adv_tax_base_amount + base);
    }
    totals.fed_amount = r2(totals.fed_amount + it.fed_amount);
    totals.wht_amount = r2(totals.wht_amount + it.wht_amount);
    const landed = r2(base
      + (it.gst_claimable ? 0 : it.gst_amount)
      + it.further_amount + it.fed_amount);
    it.landed_cost = landed;
    const totalUnits = Number(it.quantity) || 0;
    it.avg_price = totalUnits > 0 ? r4(landed / totalUnits) : 0;
  });
  return totals;
}

module.exports = {
  PRODUCT_TAX_FIELDS,
  PRODUCT_TAX_RATE_FIELDS,
  ITEM_TAXES,
  ITEM_TAX_FIELDS,
  INVOICE_TAX_TOTAL_FIELDS,
  ensurePurchaseTaxSchema,
  parseTaxRate,
  parseClaimable,
  normalizeProductTaxProfile,
  allocateBillDiscount,
  applyPurchaseItemTaxes,
};

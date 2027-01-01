// Server-authoritative invoice totals — port of
// App\Services\InvoiceCalculationService (calculateAndValidateSale /
// calculateAndValidatePurchase). Client-submitted totals are NEVER trusted;
// the server recomputes every line, discount and tax from the items.
//
// Errors are thrown as Error objects with `.status` (422/403) and `.body`
// (Laravel-shaped JSON) so route handlers can send them directly.
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const { applyPurchaseItemTaxes } = require('./purchaseTax');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

function fail(status, body) {
  const e = new Error(body.message || 'Validation failed.');
  e.status = status;
  e.body = body;
  throw e;
}
function vfail(errors, message) {
  fail(422, { message: message || 'The given data was invalid.', errors });
}

function isAdminUser(user) {
  return (user?.roles || []).some((r) => ['Admin', 'admin', 'super-admin'].includes(r.name));
}
function canUser(user, ...names) {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  const set = new Set(user.permissions || []);
  return names.some((n) => set.has(n));
}

// Resolve the supervisor authorising an override: supervisor_email +
// supervisor_password (bcrypt-checked), or any Admin/permissioned user whose
// password matches. Falls back to the current user.
async function resolveAuthorizingUser(currentUser, data, permission) {
  const supPass = String(data?.supervisor_password || '');
  const supEmail = String(data?.supervisor_email || '').trim();
  if (supPass !== '') {
    if (supEmail !== '') {
      const [rows] = await pool.query(
        'SELECT id, name, email, password, status FROM users WHERE email = ? LIMIT 1', [supEmail]);
      const u = rows[0];
      if (u && (u.status || 'active') === 'active' && await bcrypt.compare(supPass, u.password)) {
        return await loadUserAccess(u.id, u);
      }
    } else {
      const [users] = await pool.query(
        "SELECT id, name, email, password, status FROM users WHERE status = 'active'");
      for (const u of users) {
        const full = await loadUserAccess(u.id, u);
        const ok = isAdminUser(full) || (permission && canUser(full, permission));
        if (ok && await bcrypt.compare(supPass, u.password)) return full;
      }
    }
  }
  return currentUser;
}

async function loadUserAccess(userId, base) {
  const [roles] = await pool.query(
    `SELECT r.id, r.name FROM roles r JOIN model_has_roles mhr ON mhr.role_id = r.id
     WHERE mhr.model_type IN (?, ?) AND mhr.model_id = ?`, ['App\\Models\\User', 'AppModelsUser', userId]);
  const [perms] = await pool.query(
    `SELECT DISTINCT p.name FROM permissions p
     WHERE p.id IN (SELECT permission_id FROM model_has_permissions WHERE model_type IN (?, ?) AND model_id = ?)
        OR p.id IN (SELECT permission_id FROM role_has_permissions WHERE role_id IN (SELECT role_id FROM model_has_roles WHERE model_type IN (?, ?) AND model_id = ?))`,
    ['App\\Models\\User', 'AppModelsUser', userId, 'App\\Models\\User', 'AppModelsUser', userId]);
  return { ...(base || {}), id: userId, roles, permissions: perms.map((p) => p.name) };
}

function canOverrideDiscount(user) {
  if (!user) return false;
  return isAdminUser(user) || canUser(user, 'sale-invoice.discount-override');
}
function canOverrideCredit(user) {
  if (!user) return false;
  return isAdminUser(user) || canUser(user, 'sale-invoice.credit-override');
}
function canOverrideExpired(user) {
  if (!user) return false;
  return isAdminUser(user) || canUser(user, 'sale-invoice.expired-override');
}

// ------------------------------ SALE ------------------------------
async function resolveAutoTradeBonus(product, itemSaleType, invoiceDate, customerId, qty, packSize) {
  if (qty <= 0 || !product) return 0;
  try {
    if (customerId) {
      try {
        const [crows] = await pool.query('SELECT eligible_for_schemes FROM customers WHERE id = ? LIMIT 1', [customerId]);
        if (crows.length && crows[0].eligible_for_schemes !== null && Number(crows[0].eligible_for_schemes) !== 1) {
          return 0;
        }
      } catch { /* column may not exist on older DB */ }
    }
    const checkDate = String(invoiceDate || new Date().toISOString().slice(0, 10)).slice(0, 10);
    const [schemes] = await pool.query(
      `SELECT * FROM trade_schemes
       WHERE is_active = 1
         AND (start_date IS NULL OR start_date <= ?)
         AND (end_date IS NULL OR end_date >= ?)
         AND (sale_type = 'all' OR sale_type = ?)
         AND (customer_id IS NULL OR customer_id = ?)
         AND (
           (target_type = 'product' AND target_id = ?)
           OR (target_type = 'brand' AND target_id = ?)
           OR (target_type = 'category' AND target_id = ?)
         )
       ORDER BY priority DESC, id ASC
       LIMIT 1`,
      [checkDate, checkDate, itemSaleType, customerId || 0, product.id, product.brand_id || 0, product.category_id || 0]
    );
    if (!schemes.length) return 0;
    const scheme = schemes[0];
    const [slabs] = await pool.query(
      'SELECT * FROM trade_scheme_slabs WHERE trade_scheme_id = ? ORDER BY min_qty ASC, id ASC',
      [scheme.id]
    );
    if (!slabs.length) return 0;
    const evalQty = scheme.bonus_type === 'pack' ? qty / Math.max(1, packSize) : qty;
    let earned = 0;
    if (scheme.scheme_type === 'ratio') {
      const eligible = slabs.filter((s) => evalQty >= Number(s.min_qty));
      if (eligible.length) {
        const s = eligible[eligible.length - 1];
        const times = Math.floor(evalQty / Number(s.min_qty));
        earned = times * Number(s.bonus_qty);
      }
    } else if (slabs.length === 1 && (slabs[0].max_qty === null || slabs[0].max_qty === undefined)
      && Number(slabs[0].min_qty) > 0) {
      // A single open-ended slab is "10 + 1": it repeats per multiple
      // (qty 100 earns 10), exactly like a ratio. Awarding it once gave
      // bonus 1 at qty 100 (day-mimic blocker). Multi-tier brackets
      // below keep single-award semantics.
      const times = Math.floor(evalQty / Number(slabs[0].min_qty));
      earned = times * Number(slabs[0].bonus_qty);
    } else {
      const matched = slabs.filter((s) => evalQty >= Number(s.min_qty) && (s.max_qty === null || evalQty <= Number(s.max_qty)));
      if (matched.length) {
        earned = Number(matched[matched.length - 1].bonus_qty);
      }
    }
    if (!(earned > 0)) return 0;
    return scheme.bonus_type === 'pack' ? Math.round(earned * packSize) : Math.round(earned);
  } catch {
    return 0;
  }
}

async function calculateAndValidateSale(data, user, discountOverride = false) {
  const items = data.items || [];
  if (!Array.isArray(items) || items.length === 0) {
    vfail({ items: ['At least one item is required.'] });
  }
  const authorizingUser = await resolveAuthorizingUser(user, data, 'sale-invoice.discount-override');
  const productIds = [...new Set(items.map((i) => Number(i.product_id) || 0).filter(Boolean))];
  const [prodRows] = productIds.length
    ? await pool.query(`SELECT * FROM products WHERE id IN (${productIds.map(() => '?').join(',')})`, productIds)
    : [[]];
  const products = new Map(prodRows.map((p) => [Number(p.id), p]));
  // Wholesale below-cost guard (Malik, 2026-12-14): batch purchase cost
  // when a batch is named on the line, else product avg/purchase cost.
  const batchCosts = new Map();
  if (data.sale_type === 'wholesale' || items.some((i) => i?.sale_type === 'wholesale')) {
    try {
      const [bRows] = productIds.length
        ? await pool.query(
          `SELECT product_id, batch_number, unit_purchase_price, pack_purchase_price
             FROM batches WHERE product_id IN (${productIds.map(() => '?').join(',')})`, productIds)
        : [[]];
      for (const b of bRows) {
        batchCosts.set(`${Number(b.product_id)}::${String(b.batch_number || '').trim()}`, b);
      }
    } catch { /* older DB without batches table: product cost fallback */ }
  }
  const lineCosts = [];

  const calculatedItems = [];
  let grossSum = 0;
  let itemDiscSum = 0;
  const invoiceSaleType = data.sale_type || 'retail';

  for (let idx = 0; idx < items.length; idx++) {
    const raw = items[idx];
    const productId = Number(raw.product_id) || 0;
    const product = products.get(productId);
    if (!product) {
      vfail({ [`items.${idx}.product_id`]: [`Product #${productId} not found.`] });
    }
    const itemSaleType = raw.sale_type || invoiceSaleType;
    const packSize = Math.max(1, Number(raw.pack_size ?? product.pack_size ?? 1) || 1);
    let packQty = Math.max(0, Number(raw.pack_quantity) || 0);
    let unitQty = Math.max(0, Math.round(Number(raw.unit_quantity) || 0));
    let packBonus = Math.max(0, Number(raw.pack_bonus) || 0);
    let unitBonus = Math.max(0, Math.round(Number(raw.unit_bonus) || 0));
    let bonusQty = Math.max(0, Math.round(Number(raw.bonus) || 0));

    if (unitBonus > 0 && (bonusQty < 1 || bonusQty === unitBonus)) {
      bonusQty = unitBonus; packBonus = r2(bonusQty / packSize);
    } else if (packBonus > 0 && (bonusQty < 1 || bonusQty === Math.round(packBonus * packSize))) {
      bonusQty = Math.round(packBonus * packSize); unitBonus = bonusQty; packBonus = r2(bonusQty / packSize);
    } else if (bonusQty > 0) {
      unitBonus = bonusQty; packBonus = r2(bonusQty / packSize);
    }

    let qty = Math.max(0, Math.round(Number(raw.quantity) || 0));
    if (itemSaleType === 'wholesale') {
      if (unitQty > 0 && (qty < 1 || qty === unitQty)) { qty = unitQty; packQty = r2(qty / packSize); }
      else if (packQty > 0 && (qty < 1 || qty === Math.round(packQty * packSize))) { qty = Math.round(packQty * packSize); unitQty = qty; packQty = r2(qty / packSize); }
      else if (qty > 0) { unitQty = qty; packQty = r2(qty / packSize); }
    } else {
      if (qty < 1 && unitQty > 0) qty = unitQty;
      else if (qty < 1 && packQty > 0) qty = Math.round(packQty * packSize);
    }
    if (qty < 1) {
      vfail({ [`items.${idx}.quantity`]: ['Quantity must be at least 1.'] });
    }
    if (bonusQty === 0 && packBonus === 0 && unitBonus === 0 && qty > 0 && raw.auto_bonus !== false) {
      const autoBonus = await resolveAutoTradeBonus(product, itemSaleType, data.date, data.customer_id, qty, packSize);
      if (autoBonus > 0) {
        bonusQty = autoBonus;
        unitBonus = autoBonus;
        packBonus = r2(autoBonus / packSize);
      }
    }

    let price = Number(raw.price) || 0;
    let packPrice = (raw.pack_price !== undefined && raw.pack_price !== '' && raw.pack_price !== null)
      ? Number(raw.pack_price) : r2(price * packSize);
    if (!Number.isFinite(packPrice) || packPrice < 0) vfail({ [`items.${idx}.pack_price`]: ['Pack price must be a number greater than or equal to 0.'] });
    if (price <= 0 && packPrice > 0 && packSize > 0) price = r4(packPrice / packSize);
    if (price < 0) vfail({ [`items.${idx}.price`]: ['Price cannot be negative.'] });

    const discPct = Number(raw.item_discount_percentage) || 0;
    if (discPct < 0) vfail({ [`items.${idx}.item_discount_percentage`]: ['Item discount percentage cannot be negative.'] });
    if (discPct > 100) vfail({ [`items.${idx}.item_discount_percentage`]: ['Item discount percentage cannot exceed 100%.'] });

    // Maximum discount enforcement per product.
    const maxDiscount = product.max_discount !== null && product.max_discount !== undefined
      ? Number(product.max_discount) : null;
    const catalogPrice = itemSaleType === 'retail'
      ? Number(product.unit_sale_price || 0)
      : Number(product.whole_sale_unit_price || ((product.whole_sale_pack_price && packSize > 0) ? (Number(product.whole_sale_pack_price) / packSize) : 0));
    let effectiveItemDiscPct = discPct;
    if (!canOverrideDiscount(authorizingUser) && maxDiscount !== null && maxDiscount > 0 && catalogPrice > 0 && price < catalogPrice) {
      const effAfter = price * (1 - discPct / 100);
      effectiveItemDiscPct = Math.max(discPct, r2(((catalogPrice - effAfter) / catalogPrice) * 100));
    }
    if (maxDiscount !== null && maxDiscount > 0 && effectiveItemDiscPct > maxDiscount) {
      if (!discountOverride) {
        fail(422, {
          message: `Item discount of ${effectiveItemDiscPct}% on product '${product.name}' exceeds maximum allowed limit of ${maxDiscount}%. Requires supervisor override.`,
          requires_discount_override: true,
          product_id: product.id, product_name: product.name,
          max_discount: maxDiscount, requested_discount: effectiveItemDiscPct, item_index: idx,
          errors: { [`items.${idx}.item_discount_percentage`]: [`Item discount of ${effectiveItemDiscPct}% exceeds maximum allowed limit of ${maxDiscount}% for '${product.name}'.`] },
        });
      }
      if (!canOverrideDiscount(authorizingUser)) {
        fail(403, {
          message: 'You do not have permission to override maximum discount limits.',
          errors: { discount_override: ['User does not have permission to authorize discount overrides.'] },
        });
      }
    }

    const lineGross = r2(qty * price);
    const lineDiscAmt = r2((lineGross * discPct) / 100);
    const lineSubTotal = r2(lineGross - lineDiscAmt);

    // Cost for the wholesale below-purchase guard, enforced after the
    // bill discount is known (below). Batch purchase price wins when
    // the line names a batch; else avg_price (weighted purchase cost
    // incl. bonus stock), else unit/pack purchase price.
    const batchRow = batchCosts.get(`${productId}::${String(raw.batch_number ?? raw.batch ?? '').trim()}`);
    const batchUnitCost = batchRow
      ? (Number(batchRow.unit_purchase_price || 0) > 0
        ? Number(batchRow.unit_purchase_price)
        : (Number(batchRow.pack_purchase_price || 0) > 0 ? Number(batchRow.pack_purchase_price) / packSize : 0))
      : 0;
    const unitCost = batchUnitCost > 0 ? batchUnitCost
      : Number(product.avg_price || 0) > 0
        ? Number(product.avg_price)
        : Number(product.unit_purchase_price || ((product.pack_purchase_price && packSize > 0) ? (Number(product.pack_purchase_price) / packSize) : 0));
    lineCosts.push({ unitCost, source: batchUnitCost > 0 ? 'batch purchase' : 'purchase' });

    grossSum += lineGross;
    itemDiscSum += lineDiscAmt;

    calculatedItems.push({
      ...raw,
      product_id: productId,
      pack_size: packSize,
      pack_quantity: packQty,
      unit_quantity: unitQty,
      quantity: qty,
      pack_bonus: packBonus,
      unit_bonus: unitBonus,
      bonus: bonusQty,
      pack_price: r2(packPrice),
      price,
      sale_type: itemSaleType,
      item_discount_percentage: discPct,
      sub_total: lineSubTotal,
    });
  }

  grossSum = r2(grossSum);
  itemDiscSum = r2(itemDiscSum);

  // Bill / overall discount (amount takes precedence).
  let billDiscPct = 0;
  let billDiscAmt = 0;
  if (data.discount_amount !== undefined && data.discount_amount !== '' && Number(data.discount_amount) !== 0) {
    if (!Number.isFinite(Number(data.discount_amount))) vfail({ discount_amount: ['Discount amount must be a number.'] });
    billDiscAmt = r2(Number(data.discount_amount));
    if (billDiscAmt < 0) vfail({ discount_amount: ['Discount amount cannot be negative.'] });
    billDiscPct = grossSum > 0 ? r2((billDiscAmt / grossSum) * 100) : 0;
  } else if (data.discount_percentage !== undefined && data.discount_percentage !== '' && Number(data.discount_percentage) !== 0) {
    billDiscPct = Number(data.discount_percentage);
    if (!Number.isFinite(billDiscPct) || billDiscPct < 0 || billDiscPct > 100) vfail({ discount_percentage: ['Discount percentage must be between 0 and 100.'] });
    billDiscAmt = r2((grossSum * billDiscPct) / 100);
  }
  const maxAllowedBillDisc = Math.max(0, grossSum - itemDiscSum);
  if (billDiscAmt > maxAllowedBillDisc) {
    billDiscAmt = maxAllowedBillDisc;
    billDiscPct = grossSum > 0 ? r2((billDiscAmt / grossSum) * 100) : 0;
  }

  // Wholesale below-purchase guard (Malik, 2026-12-14): the open price
  // field must never save/edit a wholesale line below purchase price.
  // Effective line net = sub_total less its share of the bill discount;
  // bonus units count in the cost. Equal to purchase price is allowed.
  // No manager override. Runs in calculateAndValidateSale, so create,
  // update, held-draft convert and booker conversion (all POST/PUT
  // /api/sale-invoices) are covered by this one check.
  {
    const netBase = Math.max(0, grossSum - itemDiscSum);
    for (let idx = 0; idx < calculatedItems.length; idx++) {
      const ci = calculatedItems[idx];
      if (!(ci.sale_type === 'wholesale' || invoiceSaleType === 'wholesale')) continue;
      const { unitCost, source } = lineCosts[idx] || { unitCost: 0, source: 'purchase' };
      if (!(unitCost > 0)) continue;
      const billShare = netBase > 0 ? billDiscAmt * (ci.sub_total / netBase) : 0;
      const lineNet = r2(ci.sub_total - billShare);
      // Module 3: scheme bonus units are company-funded (claimable), so
      // they do not count against the below-purchase guard; manual bonus does.
      const outUnits = ci.quantity + ci.bonus - Math.min(ci.bonus, Number(ci._scheme_bonus_units) || 0);
      const lineCost = r2(outUnits * unitCost);
      if (lineNet < lineCost - 0.01) {
        const product = products.get(ci.product_id);
        const effUnit = ci.quantity > 0 ? r2(lineNet / ci.quantity) : 0;
        const msg = `Wholesale price below purchase price for '${product.name}': entered Rs. ${r2(ci.price).toFixed(2)}/unit (Rs. ${r2(ci.pack_price).toFixed(2)}/pack), effective Rs. ${effUnit.toFixed(2)}/unit after discount${ci.bonus > 0 ? ` and ${ci.bonus} bonus units` : ''}, ${source} price Rs. ${r2(unitCost).toFixed(2)}/unit (Rs. ${r2(unitCost * ci.pack_size).toFixed(2)}/pack). Increase the price to at least the purchase price — invoice not saved.`;
        fail(422, {
          message: msg,
          below_purchase_price: true,
          product_id: ci.product_id, product_name: product.name, item_index: idx,
          entered_unit_price: r2(ci.price), entered_pack_price: r2(ci.pack_price),
          effective_unit_price: effUnit, purchase_unit_price: r2(unitCost),
          purchase_pack_price: r2(unitCost * ci.pack_size),
          errors: { [`items.${idx}.price`]: [msg], [`items.${idx}.pack_price`]: [msg] },
        });
      }
    }
  }

  // Combined (item + bill) discount vs product max_discount.
  if (billDiscAmt > 0 && grossSum > 0 && !canOverrideDiscount(authorizingUser)) {
    for (let idx = 0; idx < calculatedItems.length; idx++) {
      const ci = calculatedItems[idx];
      const product = products.get(ci.product_id);
      const maxDiscount = product && product.max_discount !== null && product.max_discount !== undefined
        ? Number(product.max_discount) : null;
      if (maxDiscount !== null && maxDiscount > 0) {
        const combinedPct = r2(Number(ci.item_discount_percentage) + billDiscPct);
        if (combinedPct > maxDiscount) {
          if (!discountOverride) {
            fail(422, {
              message: `Combined discount of ${combinedPct}% on product '${product.name}' exceeds maximum allowed limit of ${maxDiscount}%. Requires supervisor override.`,
              requires_discount_override: true,
              product_id: product.id, product_name: product.name,
              max_discount: maxDiscount, requested_discount: combinedPct, item_index: idx,
              errors: { discount_amount: [`Combined discount of ${combinedPct}% exceeds maximum allowed limit of ${maxDiscount}% for '${product.name}'.`] },
            });
          }
          fail(403, {
            message: 'You do not have permission to override maximum discount limits.',
            errors: { discount_override: ['User does not have permission to authorize discount overrides.'] },
          });
        }
      }
    }
  }

  const taxableBase = Math.max(0, grossSum - itemDiscSum - billDiscAmt);
  let taxPct = 0;
  let taxAmt = 0;
  if (data.tax_amount !== undefined && data.tax_amount !== '' && Number(data.tax_amount) !== 0) {
    if (!Number.isFinite(Number(data.tax_amount))) vfail({ tax_amount: ['Tax amount must be a number.'] });
    taxAmt = r2(Number(data.tax_amount));
    if (taxAmt < 0) vfail({ tax_amount: ['Tax amount cannot be negative.'] });
    taxPct = taxableBase > 0 ? r2((taxAmt / taxableBase) * 100) : 0;
  } else if (data.tax_percentage !== undefined && data.tax_percentage !== '' && Number(data.tax_percentage) !== 0) {
    taxPct = Number(data.tax_percentage);
    if (!Number.isFinite(taxPct) || taxPct < 0 || taxPct > 100) vfail({ tax_percentage: ['Tax percentage must be between 0 and 100.'] });
    taxAmt = r2((taxableBase * taxPct) / 100);
  }

  // Paisa-exact total (live-backend regression): a 90.50 bill stays
  // 90.50, never integer-rounded to 91/90.
  const total = r2(taxableBase + taxAmt);

  return {
    items: calculatedItems,
    gross_amount: grossSum,
    item_discount: itemDiscSum,
    discount_percentage: billDiscPct,
    discount_amount: billDiscAmt,
    tax_percentage: taxPct,
    tax_amount: taxAmt,
    total,
  };
}

// ------------------------------ PURCHASE ------------------------------
async function calculateAndValidatePurchase(data, user) {
  const items = data.items || [];
  if (!Array.isArray(items) || items.length === 0) {
    vfail({ items: ['At least one item is required.'] });
  }
  const productIds = [...new Set(items.map((r) => Number(r?.product_id)).filter((id) => Number.isInteger(id) && id > 0))];
  if (productIds.length !== [...new Set(items.map((r) => r?.product_id))].length || productIds.length === 0) {
    vfail({ items: ['Every item must specify a valid product_id.'] });
  }
  const [pRows] = await pool.query(`SELECT id FROM products WHERE id IN (${productIds.map(() => '?').join(',')})`, productIds);
  const existingIds = new Set(pRows.map((p) => Number(p.id)));
  items.forEach((raw, idx) => {
    if (!existingIds.has(Number(raw?.product_id))) {
      vfail({ [`items.${idx}.product_id`]: [`Product #${raw?.product_id} not found.`] });
    }
  });
  const calculatedItems = [];
  let rowsTotal = 0;

  for (let idx = 0; idx < items.length; idx++) {
    const raw = items[idx];
    const packSize = Number(raw.pack_size) || 0;
    let packQty = Number(raw.pack_quantity) || 0;
    let unitQty = Number(raw.unit_quantity) || 0;
    let packPurchasePrice = Number(raw.pack_purchase_price) || 0;
    let unitPurchasePrice = Number(raw.unit_purchase_price) || 0;
    let packBonus = Number(raw.pack_bonus) || 0;
    let unitBonus = Number(raw.unit_bonus) || 0;
    const discPct = Number(raw.item_discount_percentage) || 0;

    const neg = (field, label) => vfail({ [`items.${idx}.${field}`]: [`${label} cannot be negative.`] });
    if (packQty < 0) neg('pack_quantity', 'Pack quantity');
    if (unitQty < 0) neg('unit_quantity', 'Unit quantity');
    if (packBonus < 0) neg('pack_bonus', 'Pack bonus');
    if (unitBonus < 0) neg('unit_bonus', 'Unit bonus');
    if (packPurchasePrice < 0) neg('pack_purchase_price', 'Pack purchase price');
    if (unitPurchasePrice < 0) neg('unit_purchase_price', 'Unit purchase price');
    if (discPct < 0 || discPct > 100) {
      vfail({ [`items.${idx}.item_discount_percentage`]: ['Discount percentage must be between 0 and 100.'] });
    }

    // Stock units are whole units. A float unit/bonus quantity (2.5)
    // must 422, never land as fractional stock; a fractional pack
    // quantity is fine only when it resolves to whole units
    // (0.2 pack x 10 = 2 units).
    for (const [field, value, label] of [
      ['unit_quantity', unitQty, 'Unit quantity'],
      ['unit_bonus', unitBonus, 'Unit bonus'],
    ]) {
      if (!Number.isFinite(value) || !Number.isInteger(value)) {
        vfail({ [`items.${idx}.${field}`]: [`${label} must be a whole number.`] });
      }
    }
    if (!Number.isFinite(packQty) || !Number.isFinite(packBonus)) {
      vfail({ [`items.${idx}.pack_quantity`]: ['Pack quantity must be a number.'] });
    }
    if (packSize > 0) {
      if (unitQty <= 0 && packQty > 0) {
        const derived = packQty * packSize;
        if (Math.abs(derived - Math.round(derived)) > 1e-9) {
          vfail({ [`items.${idx}.pack_quantity`]: ['Pack quantity must resolve to whole units.'] });
        }
        unitQty = Math.round(derived);
      } else if (packQty <= 0 && unitQty > 0) packQty = r2(unitQty / packSize);
      if (unitPurchasePrice <= 0 && packPurchasePrice > 0) unitPurchasePrice = r4(packPurchasePrice / packSize);
      else if (packPurchasePrice <= 0 && unitPurchasePrice > 0) packPurchasePrice = r2(unitPurchasePrice * packSize);
      if (unitBonus <= 0 && packBonus > 0) {
        const derivedBonus = packBonus * packSize;
        if (Math.abs(derivedBonus - Math.round(derivedBonus)) > 1e-9) {
          vfail({ [`items.${idx}.pack_bonus`]: ['Pack bonus must resolve to whole units.'] });
        }
        unitBonus = Math.round(derivedBonus);
      } else if (packBonus <= 0 && unitBonus > 0) packBonus = r2(unitBonus / packSize);
    }

    const totalUnits = unitQty + unitBonus;
    if (raw.quantity !== undefined && raw.quantity !== null && raw.quantity !== '' && Number(raw.quantity) !== totalUnits) {
      vfail({ [`items.${idx}.quantity`]: ['Stock quantity must equal paid units plus bonus units.'] });
    }
    const subTotal = r2(unitQty * unitPurchasePrice);
    const discountAmount = r2((subTotal * discPct) / 100);
    const netTotal = r2(subTotal - discountAmount);
    const avgPrice = totalUnits > 0 ? r4(netTotal / totalUnits) : 0;
    rowsTotal += netTotal;

    calculatedItems.push({
      ...raw,
      pack_size: packSize,
      pack_quantity: packQty,
      unit_quantity: unitQty,
      pack_purchase_price: packPurchasePrice,
      unit_purchase_price: unitPurchasePrice,
      pack_bonus: packBonus,
      unit_bonus: unitBonus,
      quantity: totalUnits,
      sub_total: netTotal,
      avg_price: avgPrice,
    });
  }

  rowsTotal = r2(rowsTotal);
  let billDiscPct = 0;
  let billDiscAmt = 0;
  if (data.discount_amount !== undefined && data.discount_amount !== null && data.discount_amount !== '' && Number(data.discount_amount) !== 0) {
    billDiscAmt = Number(data.discount_amount);
    if (!Number.isFinite(billDiscAmt) || billDiscAmt < 0) {
      vfail({ discount_amount: ['Discount amount must be a non-negative number.'] });
    }
    billDiscAmt = r2(billDiscAmt);
    billDiscPct = rowsTotal > 0 ? r2((billDiscAmt / rowsTotal) * 100) : 0;
  } else if (data.discount_percentage !== undefined && data.discount_percentage !== null && data.discount_percentage !== '' && Number(data.discount_percentage) !== 0) {
    billDiscPct = Number(data.discount_percentage);
    if (!Number.isFinite(billDiscPct) || billDiscPct < 0) {
      vfail({ discount_percentage: ['Discount percentage must be a non-negative number.'] });
    }
    billDiscAmt = r2((rowsTotal * billDiscPct) / 100);
  }
  if (billDiscAmt > rowsTotal) { billDiscAmt = rowsTotal; billDiscPct = 100; }
  const afterDiscount = r2(rowsTotal - billDiscAmt);

  // Per-item taxes (2026-12-22): base = line net after item discount
  // less its pro-rata bill-discount share; GST/Further/FED/Advance add
  // to payable, WHT subtracts; landed cost (avg_price) carries
  // non-claimable GST + Further + FED only. See services/purchaseTax.
  const itemTax = applyPurchaseItemTaxes(calculatedItems, rowsTotal, billDiscAmt);

  // Margin is server-authoritative, never client-sent: retail and
  // wholesale margin derive from landed avg_price (goods after item +
  // bill discount, plus non-claimable GST/Further/FED over paid+bonus)
  // PLUS Advance tax per unit, deducted once per Malik's margin rule.
  // Avg_price itself excludes Advance tax (a receivable, not stock
  // cost, so inventory/COGS is not double-counted); claimable GST and
  // WHT change neither Avg Cost nor margin.
  for (const it of calculatedItems) {
    const packSize = Number(it.pack_size) || 0;
    const unitSale = Number(it.unit_sale_price)
      || (packSize > 0 ? Number(it.pack_sale_price || 0) / packSize : 0);
    const wholeSaleUnit = Number(it.whole_sale_unit_price)
      || (packSize > 0 ? Number(it.whole_sale_pack_price || 0) / packSize : 0)
      || unitSale;
    const avg = Number(it.avg_price) || 0;
    const units = Number(it.quantity) || 0;
    const marginCost = avg + (units > 0 ? (Number(it.adv_tax_amount) || 0) / units : 0);
    it.margin = unitSale > 0 ? r2(((unitSale - marginCost) / unitSale) * 100) : 0;
    it.whole_sale_margin = wholeSaleUnit > 0
      ? r2(((wholeSaleUnit - marginCost) / wholeSaleUnit) * 100) : 0;
  }

  // Legacy invoice-level tax: only when NO per-item tax is present.
  // With per-item taxes the legacy amount/percentage is dropped (not
  // stored, not added) so GST is never counted twice. All-zero/absent
  // per-item taxes keep the legacy behaviour exactly.
  let taxPct = 0;
  let taxAmt = 0;
  if (!itemTax.has_item_taxes) {
    if (data.tax_amount !== undefined && data.tax_amount !== null && data.tax_amount !== '' && Number(data.tax_amount) !== 0) {
      taxAmt = Number(data.tax_amount);
      if (!Number.isFinite(taxAmt) || taxAmt < 0) {
        vfail({ tax_amount: ['Tax amount must be a non-negative number.'] });
      }
      taxAmt = r2(taxAmt);
      taxPct = afterDiscount > 0 ? r2((taxAmt / afterDiscount) * 100) : 0;
    } else if (data.tax_percentage !== undefined && data.tax_percentage !== null && data.tax_percentage !== '' && Number(data.tax_percentage) !== 0) {
      taxPct = Number(data.tax_percentage);
      if (!Number.isFinite(taxPct) || taxPct < 0) {
        vfail({ tax_percentage: ['Tax percentage must be a non-negative number.'] });
      }
      taxAmt = r2((afterDiscount * taxPct) / 100);
    }
  }
  // Total includes the per-item Advance sum; the route records that
  // same sum as invoice advance_tax_amount (236H ledger) and must not
  // add it again. A legacy/auto invoice-level advance (no per-item
  // Advance) is still added by the route on top of this total.
  const totalAmount = r2(afterDiscount
    + itemTax.gst_amount + itemTax.further_amount + itemTax.fed_amount
    + itemTax.adv_tax_amount - itemTax.wht_amount + taxAmt);

  // Malik 2026-12-24: the typed supplier Bill Amt is authoritative.
  // It must never be discarded because the client total differs from
  // this calc total — the invoice-level Advance tax is added after
  // calc, so a PO-receive bill greater than the PO/goods amount
  // (goods 1000 + Adv 5 = Bill Amt 1005) mismatched by the Adv amount
  // and Show/Edit reverted to the PO amount (rowsTotal). Only an
  // absent/zero placeholder (API clients) falls back to goods total.
  const typedBillAmt = Number(data.invoice_amount);
  const invoiceAmount = (data.invoice_amount !== undefined && data.invoice_amount !== null
    && data.invoice_amount !== '' && Number.isFinite(typedBillAmt) && typedBillAmt > 0)
    ? r2(typedBillAmt) : rowsTotal;

  return {
    items: calculatedItems,
    invoice_amount: invoiceAmount,
    discount_percentage: billDiscPct,
    discount_amount: billDiscAmt,
    tax_percentage: taxPct,
    tax_amount: taxAmt,
    total_amount: totalAmount,
    // Per-item tax totals (persisted on purchase_invoices; the Advance
    // sum is recorded via advance_tax_amount by the route).
    gst_amount: itemTax.gst_amount,
    gst_claimable_amount: itemTax.gst_claimable_amount,
    further_amount: itemTax.further_amount,
    adv_tax_amount: itemTax.adv_tax_amount,
    adv_tax_base_amount: itemTax.adv_tax_base_amount,
    fed_amount: itemTax.fed_amount,
    wht_amount: itemTax.wht_amount,
    has_item_taxes: itemTax.has_item_taxes,
  };
}

module.exports = {
  r2,
  fail,
  vfail,
  isAdminUser,
  canUser,
  canOverrideDiscount,
  canOverrideCredit,
  canOverrideExpired,
  resolveAuthorizingUser,
  loadUserAccess,
  calculateAndValidateSale,
  calculateAndValidatePurchase,
};

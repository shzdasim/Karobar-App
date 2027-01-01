// resources/js/Formula/PurchaseInvoice.js
import { PURCHASE_TAX_DEFS, isClaimable } from "../utils/purchaseTax.js";

/**
 * Safe numeric coercion that treats empty strings, null, undefined as 0.
 */
const n = (v) => (v === "" || v === null || v === undefined ? 0 : Number(v) || 0);

/**
 * Round safely to 2 decimals.
 */
// Match server r2 (Math.round) exactly: toFixed rounds 27.075 -> 27.07
// while the server stores 27.08, a 1-paisa footer/total split.
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : 0);

/**
 * Recalculate a single invoice row.
 *
 * Rules:
 * - Total quantity shown to user = unit_quantity + unit_bonus.
 * - Bonus cost is spread over all units (paid + bonus) when computing avg cost.
 * - Margin % = (sale - cost) / sale * 100 using unit sale price and averaged unit cost.
 * - Two-way sync pack/unit fields using pack_size.
 */
export function recalcItem(item, changedField = null) {
  const packSize = n(item.pack_size);

  // Pull values as numbers
  let packQty = n(item.pack_quantity);
  let unitQty = n(item.unit_quantity);

  let packPurchase = n(item.pack_purchase_price);
  let unitPurchase = n(item.unit_purchase_price);

  let packSale = n(item.pack_sale_price);
  let unitSale = n(item.unit_sale_price);

  // Wholesale prices - default to sale prices if not provided
  let wholeSalePack = n(item.whole_sale_pack_price);
  let wholeSaleUnit = n(item.whole_sale_unit_price);
  
  // If wholesale price is not provided, default to sale price
  if (wholeSalePack === 0 && packSale > 0) {
    wholeSalePack = packSale;
  }
  if (wholeSaleUnit === 0 && unitSale > 0) {
    wholeSaleUnit = unitSale;
  }

  let packBonus = n(item.pack_bonus);
  let unitBonus = n(item.unit_bonus);

  const discountPct = n(item.item_discount_percentage);

  // ------------------------------
  // Two-way sync (respect changedField)
  // ------------------------------
  if (packSize > 0) {
    // Quantity
    if (changedField === "pack_quantity") unitQty = Math.round(packQty * packSize);
    else if (changedField === "unit_quantity") packQty = Math.round((unitQty / packSize) * 1000) / 1000;
    else if (changedField === "pack_size") {
      if (packQty > 0 && unitQty === 0) unitQty = Math.round(packQty * packSize);
      else if (unitQty > 0 && packQty === 0) packQty = unitQty / packSize;
    }

    // Purchase price
    if (changedField === "pack_purchase_price") unitPurchase = packPurchase / packSize;
    else if (changedField === "unit_purchase_price") packPurchase = unitPurchase * packSize;
    else if (changedField === "pack_size") {
      if (packPurchase > 0 && unitPurchase === 0) unitPurchase = packPurchase / packSize;
      else if (unitPurchase > 0 && packPurchase === 0) packPurchase = unitPurchase * packSize;
    }

    // Sale price
    if (changedField === "pack_sale_price") unitSale = packSale / packSize;
    else if (changedField === "unit_sale_price") packSale = unitSale * packSize;
    else if (changedField === "pack_size") {
      if (packSale > 0 && unitSale === 0) unitSale = packSale / packSize;
      else if (unitSale > 0 && packSale === 0) packSale = unitSale * packSize;
    }

    // Wholesale price
    if (changedField === "whole_sale_pack_price") wholeSaleUnit = wholeSalePack / packSize;
    else if (changedField === "whole_sale_unit_price") wholeSalePack = wholeSaleUnit * packSize;
    else if (changedField === "pack_size") {
      if (wholeSalePack > 0 && wholeSaleUnit === 0) wholeSaleUnit = wholeSalePack / packSize;
      else if (wholeSaleUnit > 0 && wholeSalePack === 0) wholeSalePack = wholeSaleUnit * packSize;
    }

    // Bonus
    if (changedField === "pack_bonus") unitBonus = Math.round(packBonus * packSize);
    else if (changedField === "unit_bonus") packBonus = Math.round((unitBonus / packSize) * 1000) / 1000;
    else if (changedField === "pack_size") {
      if (packBonus > 0 && unitBonus === 0) unitBonus = Math.round(packBonus * packSize);
      else if (unitBonus > 0 && packBonus === 0) packBonus = unitBonus / packSize;
    }
  } else {
    unitQty = Math.round(unitQty);
    unitBonus = Math.round(unitBonus);
  }

  // ------------------------------
  // Totals & pricing
  // ------------------------------
  const paidUnits = unitQty; // excludes free units
  const bonusUnits = unitBonus; // already converted from pack_bonus
  const totalUnits = paidUnits + bonusUnits; // UI: qty + bonus

  const subTotal = paidUnits * unitPurchase;
  const discountAmount = (subTotal * discountPct) / 100;
  const netTotal = subTotal - discountAmount; // goods net — the tax base

  // Per-item taxes (Design 4): each amount = round2(goods net x rate%),
  // same base for every kind, never compounded on another tax.
  const taxAmounts = {};
  for (const def of PURCHASE_TAX_DEFS) {
    taxAmounts[def.amountField] = r2((netTotal * n(item[def.rateField])) / 100);
  }
  const gstClaimable = isClaimable(item.gst_claimable) ? 1 : 0;
  // Landed Avg Cost: non-claimable GST + Further + FED are stock cost.
  // Claimable GST is an input-tax receivable, Adv tax a receivable, WHT
  // money kept back — none enters Avg Cost (stock/COGS stays clean).
  // Malik's margin rule: Advance tax is still deducted once from the
  // retail/wholesale margin below (margin cost = Avg Cost + Adv/unit).
  const landedTotal = netTotal
    + (gstClaimable ? 0 : taxAmounts.gst_amount)
    + taxAmounts.further_amount
    + taxAmounts.fed_amount;
  // Row payable: goods + every tax added, less WHT kept back.
  const linePayable = netTotal
    + taxAmounts.gst_amount + taxAmounts.further_amount
    + taxAmounts.adv_tax_amount + taxAmounts.fed_amount
    - taxAmounts.wht_amount;

  const avgPrice = totalUnits > 0 ? landedTotal / totalUnits : 0;

  const nonClaimableRate = (gstClaimable ? 0 : n(item.gst_rate))
    + n(item.further_rate) + n(item.fed_rate);
  // Before a quantity is typed there is no landed total to average, but
  // margin must still move live with taxes. Fall back to the discounted
  // unit purchase price plus non-claimable GST/Further/FED for Avg Cost,
  // plus Advance tax for margin only. Claimable GST and WHT never enter.
  const advPerUnit = totalUnits > 0 ? taxAmounts.adv_tax_amount / totalUnits : 0;
  const costForMargin = avgPrice > 0
    ? avgPrice + advPerUnit
    : unitPurchase * (1 - discountPct / 100)
      * (1 + (nonClaimableRate + n(item.adv_tax_rate)) / 100);
  
  // Retail Margin - calculated from unit sale price
  const margin = unitSale > 0 ? ((unitSale - costForMargin) / unitSale) * 100 : "";
  
  // Wholesale Margin - calculated from wholesale unit price
  const wholeSaleMargin = wholeSaleUnit > 0 ? ((wholeSaleUnit - costForMargin) / wholeSaleUnit) * 100 : "";

  // Helper to preserve the raw text for the field currently being edited.
  const preserve = (fieldName, computedValue) =>
    changedField === fieldName ? item[fieldName] : computedValue;

  return {
    ...item,

    // Preserve raw input for the field being edited so users can type "34." etc.
    pack_quantity: preserve("pack_quantity", packQty),
    unit_quantity: preserve("unit_quantity", unitQty),

    pack_purchase_price: preserve("pack_purchase_price", packPurchase),
    unit_purchase_price: preserve("unit_purchase_price", unitPurchase),

    pack_sale_price: preserve("pack_sale_price", packSale),
    unit_sale_price: preserve("unit_sale_price", unitSale),

    whole_sale_pack_price: preserve("whole_sale_pack_price", wholeSalePack),
    whole_sale_unit_price: preserve("whole_sale_unit_price", wholeSaleUnit),

    pack_bonus: preserve("pack_bonus", packBonus),
    unit_bonus: preserve("unit_bonus", unitBonus),

    // Per-item tax snapshot (rates keep the raw text being typed)
    gst_rate: preserve("gst_rate", n(item.gst_rate)),
    gst_amount: taxAmounts.gst_amount,
    gst_claimable: gstClaimable,
    further_rate: preserve("further_rate", n(item.further_rate)),
    further_amount: taxAmounts.further_amount,
    adv_tax_rate: preserve("adv_tax_rate", n(item.adv_tax_rate)),
    adv_tax_amount: taxAmounts.adv_tax_amount,
    fed_rate: preserve("fed_rate", n(item.fed_rate)),
    fed_amount: taxAmounts.fed_amount,
    wht_rate: preserve("wht_rate", n(item.wht_rate)),
    wht_amount: taxAmounts.wht_amount,

    // Computed/summary fields. goods_net is the tax base; sub_total is
    // the row payable (goods + taxes - WHT), as shown in the grid.
    quantity: totalUnits,
    goods_net: r2(netTotal),
    sub_total: r2(linePayable),
    avg_price: r2(avgPrice),
    margin: margin === "" ? "" : Number.isFinite(margin) ? r2(margin) : "",
    whole_sale_margin: wholeSaleMargin === "" ? "" : Number.isFinite(wholeSaleMargin) ? r2(wholeSaleMargin) : "",
  };
}

/**
 * Goods net for one row. Rows edited in the grid carry goods_net from
 * recalcItem; rows loaded from the server may not, so derive it the same
 * way (paid units x unit price, less item discount).
 */
function rowGoodsNet(it) {
  if (it?.goods_net !== undefined && it?.goods_net !== null && it?.goods_net !== "") {
    return n(it.goods_net);
  }
  const gross = n(it?.unit_quantity) * n(it?.unit_purchase_price);
  if (gross > 0) return gross - (gross * n(it?.item_discount_percentage)) / 100;
  // Bare row carrying only a sub_total (legacy/test shape): goods net is
  // the payable with its tax amounts taken back off.
  return n(it?.sub_total)
    - n(it?.gst_amount) - n(it?.further_amount) - n(it?.adv_tax_amount)
    - n(it?.fed_amount) + n(it?.wht_amount);
}

/** One tax amount for a row: stored amount wins, else rate x goods net. */
function rowTaxAmount(it, def, goodsNet) {
  if (it?.[def.amountField] !== undefined && it?.[def.amountField] !== null && it?.[def.amountField] !== "") {
    return n(it[def.amountField]);
  }
  return r2((goodsNet * n(it?.[def.rateField])) / 100);
}

/**
 * Pro-rata bill-discount shares in whole paisa (largest remainder) —
 * mirrors the server allocation exactly so row tax bases match.
 */
function allocateBillDiscount(goodsNets, goodsTotal, discountAmt) {
  const shares = goodsNets.map(() => 0);
  const discPaisa = Math.round(r2(discountAmt) * 100);
  if (!(discPaisa > 0) || !(goodsTotal > 0)) return shares;
  const exact = goodsNets.map((net) => (discPaisa * Math.max(0, net)) / goodsTotal);
  let assigned = 0;
  exact.forEach((x, i) => { shares[i] = Math.floor(x); assigned += shares[i]; });
  const byRemainder = exact
    .map((x, i) => ({ i, rem: x - Math.floor(x) }))
    .sort((a, b) => (b.rem - a.rem) || (a.i - b.i));
  for (let k = 0; assigned < discPaisa && k < byRemainder.length; k++, assigned++) {
    shares[byRemainder[k].i] += 1;
  }
  return shares.map((paisa) => paisa / 100);
}

/**
 * Recalculate footer totals (server contract).
 *
 * Tax base per row = goods net less its pro-rata bill-discount share;
 * each amount = round2(base x rate%). Row amounts, Sub Total (payable),
 * Avg and Margin are refreshed on that base.
 * TOTAL = Goods - bill discount + GST + Further + Adv + FED - WHT
 *         (+ legacy invoice tax, only when no per-item tax amount is
 *          present, so old invoices keep their total and nothing
 *          double-counts).
 * Advance tax: the per-row Adv% sum when rows carry it, else the
 * invoice-level 236H amount (auto preview / typed override) as before.
 */
export function recalcFooter(form, changedField = null) {
  const sourceItems = form.items || [];
  const goodsNets = sourceItems.map(rowGoodsNet);
  const goodsTotal = r2(goodsNets.reduce((sum, net) => sum + net, 0));
  // Discount summary: row Disc% money, so Goods reconciles with the
  // gross row values (gross - item disc = goods).
  const itemDiscountTotal = r2(sourceItems.reduce((sum, it) => {
    const gross = n(it?.unit_quantity) * n(it?.unit_purchase_price);
    return sum + (gross * n(it?.item_discount_percentage)) / 100;
  }, 0));

  let discountPct = n(form.discount_percentage);
  let discountAmt = n(form.discount_amount);
  let taxPct = n(form.tax_percentage);
  let taxAmt = n(form.tax_amount);

  // --- Bill discount (on goods) ---
  if (changedField === "discount_amount" || (changedField === "init" && discountAmt > 0)) {
    // On load the saved amount is authoritative: deriving it back from
    // the rounded % silently rewrote Rs 1,234 as Rs 1,230 on Edit.
    discountPct = goodsTotal > 0 ? (discountAmt / goodsTotal) * 100 : 0;
  } else {
    discountAmt = (goodsTotal * discountPct) / 100;
  }
  if (discountAmt > goodsTotal) {
    discountAmt = goodsTotal;
    discountPct = goodsTotal > 0 ? 100 : 0;
  }
  discountAmt = r2(discountAmt);
  const afterDiscount = r2(goodsTotal - discountAmt);

  // --- Per-item taxes on the discounted base ---
  const shares = allocateBillDiscount(goodsNets, goodsTotal, discountAmt);
  const taxTotals = { gst: 0, further: 0, adv: 0, fed: 0, wht: 0 };
  let hasItemTax = false;
  let hasRowAdv = false;
  const items = sourceItems.map((it, idx) => {
    const base = r2(Math.max(0, goodsNets[idx] - shares[idx]));
    const amounts = {};
    for (const def of PURCHASE_TAX_DEFS) {
      // A rate on the row is authoritative; an amount-only row (loaded
      // snapshot without a rate) keeps its amount, like the server.
      amounts[def.amountField] = it?.[def.rateField] !== undefined && it?.[def.rateField] !== null && it?.[def.rateField] !== ""
        ? r2((base * n(it[def.rateField])) / 100)
        : rowTaxAmount(it, def, base);
      taxTotals[def.key] = r2(taxTotals[def.key] + amounts[def.amountField]);
      if (amounts[def.amountField] > 0) hasItemTax = true;
      if (def.key === "adv" && (amounts[def.amountField] > 0 || n(it?.[def.rateField]) > 0)) hasRowAdv = true;
    }
    const claimable = isClaimable(it?.gst_claimable);
    const landed = base
      + (claimable ? 0 : amounts.gst_amount)
      + amounts.further_amount + amounts.fed_amount;
    const totalUnits = n(it?.quantity) || (n(it?.unit_quantity) + n(it?.unit_bonus));
    const avgPrice = totalUnits > 0 ? landed / totalUnits : 0;
    // Never preserve a stale margin: before quantity entry, preview Avg
    // Cost from discounted unit purchase price + non-claimable
    // GST/Further/FED, and margin from that Avg Cost + Advance tax once.
    // Advance stays out of Avg Cost itself (receivable, not stock cost);
    // claimable GST/WHT enter neither.
    const packSize = n(it?.pack_size);
    const unitPurchase = n(it?.unit_purchase_price)
      || (packSize > 0 ? n(it?.pack_purchase_price) / packSize : 0);
    const nonClaimableRate = (claimable ? 0 : n(it?.gst_rate))
      + n(it?.further_rate) + n(it?.fed_rate);
    const previewAvg = unitPurchase
      * (1 - n(it?.item_discount_percentage) / 100)
      * (1 - discountPct / 100)
      * (1 + nonClaimableRate / 100);
    const advPerUnit = totalUnits > 0
      ? amounts.adv_tax_amount / totalUnits
      : unitPurchase * (1 - n(it?.item_discount_percentage) / 100)
        * (1 - discountPct / 100) * n(it?.adv_tax_rate) / 100;
    const costForMargin = (totalUnits > 0 ? avgPrice : previewAvg) + advPerUnit;
    const unitSale = n(it?.unit_sale_price)
      || (packSize > 0 ? n(it?.pack_sale_price) / packSize : 0);
    const wholeSaleUnit = n(it?.whole_sale_unit_price)
      || (packSize > 0 ? n(it?.whole_sale_pack_price) / packSize : 0)
      || unitSale;
    const marginOf = (price) => (price > 0 && (totalUnits > 0 || costForMargin > 0)
      ? r2(((price - costForMargin) / price) * 100)
      : "");
    const computed = {
      ...amounts,
      goods_net: r2(goodsNets[idx]),
      tax_base: base,
      sub_total: goodsNets[idx] === 0 && !it?.product_id ? "" : r2(base + amounts.gst_amount + amounts.further_amount
        + amounts.adv_tax_amount + amounts.fed_amount - amounts.wht_amount),
      avg_price: r2(totalUnits > 0 ? avgPrice : previewAvg),
      margin: marginOf(unitSale),
      whole_sale_margin: marginOf(wholeSaleUnit),
    };
    // Identity-preserving: an unchanged row keeps its object, so the
    // memoized grid row skips re-rendering on another row's keystroke.
    if (it && Object.keys(computed).every((k) => it[k] === computed[k])) return it;
    return { ...it, ...computed };
  });

  // --- Legacy invoice-level tax (pre per-item invoices only) ---
  if (hasItemTax) {
    taxPct = 0;
    taxAmt = 0;
  } else if (changedField === "tax_amount" || (changedField === "init" && taxAmt > 0)) {
    taxPct = afterDiscount > 0 ? (taxAmt / afterDiscount) * 100 : 0;
  } else {
    taxAmt = (afterDiscount * taxPct) / 100;
  }
  if (taxAmt < 0) taxAmt = 0;

  // Advance tax u/s 236H: part of what we pay the supplier, tracked as a
  // receivable — never Avg Cost, deducted once in margin. Row sum wins.
  // Explicit Adv % all (including 0) makes the row sum authoritative:
  // never fall back to a stale invoice-level amount (15.39 @0% bug).
  const advanceTaxAmt = hasRowAdv || form.advance_tax_rows_authoritative
    ? taxTotals.adv
    : Math.max(0, n(form.advance_tax_amount));

  const total = afterDiscount
    + taxTotals.gst + taxTotals.further + taxTotals.fed - taxTotals.wht
    + taxAmt + advanceTaxAmt;

  return {
    ...form,
    items,
    rows_total: goodsTotal,
    goods_total: goodsTotal,
    item_discount_total: itemDiscountTotal,
    gross_before_item_discount: r2(goodsTotal + itemDiscountTotal),
    gst_total: taxTotals.gst,
    further_total: taxTotals.further,
    adv_tax_total: taxTotals.adv,
    fed_total: taxTotals.fed,
    wht_total: taxTotals.wht,
    discount_percentage: r2(discountPct),
    discount_amount: discountAmt,
    tax_percentage: r2(taxPct),
    tax_amount: r2(taxAmt),
    advance_tax_amount: r2(advanceTaxAmt),
    total_amount: r2(total),
  };
}

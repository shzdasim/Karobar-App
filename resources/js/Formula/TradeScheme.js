// resources/js/Formula/TradeScheme.js
// Port of the .NET Formula/TradeScheme.js + TradeSchemeService.EvaluateBonusAsync.
// Evaluates trade-scheme eligibility and calculates the bonus for a sale
// invoice line item, and fetches the applicable active schemes from the API.
//
// Supports both Wholesale (pack + unit sync) and Retail (units) sale invoices.
//
// evaluateTradeScheme(item, activeSchemes, productObj, options)
//   item: line row { product_id, brand_id?, category_id?, pack_size?,
//         pack_quantity?, unit_quantity?, quantity?, is_custom_bonus?,
//         applied_scheme_id?, applied_scheme_name?, pack_bonus?, unit_bonus?, bonus? }
//   activeSchemes: list from GET /api/trade-schemes/active-lookup
//   productObj: extra product master data { brand_id, category_id, pack_size }
//   options: { sale_type: 'wholesale' | 'retail' }
//   => { matched, scheme_id, scheme_name, scheme_type?, bonus_type?,
//        pack_bonus, unit_bonus, bonus, bonus_product_id?, bonus_product?,
//        pendingSlab?, overridden? }
//
// fetchBonusForLine({ product_id, qty, pack_quantity, unit_quantity,
//                     customer_id, date, sale_type, product })
//   Calls active-lookup for the line and returns the evaluated bonus — the
//   one-call helper for the sale-invoice form. Returns the same shape as
//   evaluateTradeScheme, with matched=false when nothing applies.
import axios from "axios";

export function evaluateTradeScheme(item, activeSchemes = [], productObj = null, options = {}) {
  const noMatch = () => ({
    matched: false,
    scheme_id: null,
    scheme_name: null,
    pack_bonus: "",
    unit_bonus: "",
    bonus: "",
  });

  if (!item || !item.product_id || !Array.isArray(activeSchemes) || activeSchemes.length === 0) {
    return noMatch();
  }

  // If the user has explicitly customised or waived the bonus for this line,
  // do not overwrite it.
  if (item.is_custom_bonus) {
    return {
      matched: Boolean(item.applied_scheme_id),
      scheme_id: item.applied_scheme_id || null,
      scheme_name: item.applied_scheme_name || null,
      pack_bonus: item.pack_bonus ?? "",
      unit_bonus: item.unit_bonus ?? "",
      bonus: item.bonus ?? "",
      overridden: true,
    };
  }

  const productId = Number(item.product_id);
  const brandId = Number(item.brand_id || productObj?.brand_id || 0) || null;
  const categoryId = Number(item.category_id || productObj?.category_id || 0) || null;
  const packSize = Math.max(1, Number(item.pack_size || productObj?.pack_size || 1));

  const packQty = Math.max(0, Number(item.pack_quantity || 0));
  const unitQty = Math.max(0, Math.floor(Number(item.unit_quantity || 0)));
  const rawQty = Math.max(0, Math.floor(Number(item.quantity || 0)));

  // Determine exact totalUnits and purchasedPacks without double-counting
  // (in Wholesale mode, pack_quantity and unit_quantity are two-way synced
  // representations of the same quantity).
  let totalUnits = 0;
  if (rawQty > 0) {
    totalUnits = rawQty;
  } else if (unitQty > 0 && (packQty <= 0 || Math.round(packQty * packSize) === unitQty)) {
    totalUnits = unitQty;
  } else if (packQty > 0 && unitQty <= 0) {
    totalUnits = Math.round(packQty * packSize);
  } else {
    totalUnits = Math.round(packQty * packSize) + unitQty;
  }

  const purchasedPacks =
    packQty > 0 && Math.round(packQty * packSize) === totalUnits
      ? packQty
      : packSize > 0
        ? totalUnits / packSize
        : 0;

  if (totalUnits <= 0 && packQty <= 0) {
    return noMatch();
  }

  // Priority 1: direct product match; 2: brand; 3: category.
  let matchedScheme = activeSchemes.find(
    (s) => s.target_type === "product" && Number(s.target_id) === productId
  );
  if (!matchedScheme && brandId) {
    matchedScheme = activeSchemes.find(
      (s) => s.target_type === "brand" && Number(s.target_id) === brandId
    );
  }
  if (!matchedScheme && categoryId) {
    matchedScheme = activeSchemes.find(
      (s) => s.target_type === "category" && Number(s.target_id) === categoryId
    );
  }

  if (!matchedScheme || !Array.isArray(matchedScheme.slabs) || matchedScheme.slabs.length === 0) {
    return noMatch();
  }

  const bonusType = matchedScheme.bonus_type || "pack";
  const sortedSlabs = [...matchedScheme.slabs].sort(
    (a, b) => Number(a.min_qty) - Number(b.min_qty)
  );

  let packBonus = 0;
  let unitBonus = 0;
  let bonusUnits = 0;
  let matchedSlab = null;

  if (matchedScheme.scheme_type === "ratio") {
    const firstSlab = sortedSlabs[0];
    const minQ = Number(firstSlab?.min_qty || 0);
    const bQ = Number(firstSlab?.bonus_qty || 0);
    const bonusProdPackSize = Math.max(
      1,
      Number(firstSlab?.bonus_product?.pack_size || packSize)
    );

    if (minQ > 0 && bQ > 0) {
      if (bonusType === "pack") {
        // Buy minQ packs, get bQ packs free — repeated per multiplier.
        if (purchasedPacks + 1e-9 >= minQ) {
          const multiplier = Math.floor((purchasedPacks + 1e-9) / minQ);
          if (multiplier > 0) {
            packBonus = Number((multiplier * bQ).toFixed(2));
            unitBonus = Math.round(packBonus * bonusProdPackSize);
            bonusUnits = unitBonus;
            matchedSlab = firstSlab;
          }
        }
      } else if (totalUnits >= minQ) {
        const multiplier = Math.floor(totalUnits / minQ);
        if (multiplier > 0) {
          unitBonus = Math.round(multiplier * bQ);
          packBonus = bonusProdPackSize > 0 ? Number((unitBonus / bonusProdPackSize).toFixed(2)) : 0;
          bonusUnits = unitBonus;
          matchedSlab = firstSlab;
        }
      }
    }
  } else if (
    sortedSlabs.length === 1 &&
    (sortedSlabs[0].max_qty === null ||
      sortedSlabs[0].max_qty === undefined ||
      sortedSlabs[0].max_qty === "") &&
    Number(sortedSlabs[0].min_qty) > 0
  ) {
    // A single open-ended slab is "10 + 1": it repeats per multiple
    // (qty 100 earns 10), exactly like a ratio — awarding it once gave
    // bonus 1 at qty 100. Mirrors server invoiceCalc resolveAutoTradeBonus.
    const slab = sortedSlabs[0];
    const minQ = Number(slab.min_qty || 0);
    const awarded = Number(slab.bonus_qty || 0);
    const bonusProdPackSize = Math.max(
      1,
      Number(slab?.bonus_product?.pack_size || packSize)
    );
    const evalQty = bonusType === "pack" ? purchasedPacks : totalUnits;
    const multiplier = Math.floor((evalQty + 1e-9) / minQ);
    if (multiplier > 0 && awarded > 0) {
      if (bonusType === "pack") {
        packBonus = Number((multiplier * awarded).toFixed(2));
        unitBonus = Math.round(packBonus * bonusProdPackSize);
      } else {
        unitBonus = Math.round(multiplier * awarded);
        packBonus =
          bonusProdPackSize > 0
            ? Number((unitBonus / bonusProdPackSize).toFixed(2))
            : 0;
      }
      bonusUnits = unitBonus;
      matchedSlab = slab;
    }
  } else {
    // Tiered slabs (in packs when bonus_type === 'pack', else units):
    // the single bracket the quantity falls into wins.
    const wholePurchasedPacks = Math.floor(purchasedPacks + 1e-9);
    for (const slab of sortedSlabs) {
      const minQ = Number(slab.min_qty || 0);
      const maxQ =
        slab.max_qty !== null && slab.max_qty !== undefined && slab.max_qty !== ""
          ? Number(slab.max_qty)
          : null;
      const awarded = Number(slab.bonus_qty || 0);
      const bonusProdPackSize = Math.max(
        1,
        Number(slab?.bonus_product?.pack_size || packSize)
      );

      if (bonusType === "pack") {
        if (purchasedPacks + 1e-9 >= minQ && (maxQ === null || wholePurchasedPacks <= maxQ)) {
          packBonus = Number(awarded.toFixed(2));
          unitBonus = Math.round(packBonus * bonusProdPackSize);
          bonusUnits = unitBonus;
          matchedSlab = slab;
          break;
        }
      } else if (totalUnits >= minQ && (maxQ === null || totalUnits <= maxQ)) {
        unitBonus = Math.round(awarded);
        packBonus = bonusProdPackSize > 0 ? Number((unitBonus / bonusProdPackSize).toFixed(2)) : 0;
        bonusUnits = unitBonus;
        matchedSlab = slab;
        break;
      }
    }
  }

  if ((packBonus <= 0 && unitBonus <= 0 && bonusUnits <= 0) || !matchedSlab) {
    return {
      matched: true,
      scheme_id: matchedScheme.id,
      scheme_name: matchedScheme.name,
      pack_bonus: "",
      unit_bonus: "",
      bonus: "",
      pendingSlab: true, // Scheme exists on the product, threshold not reached yet.
    };
  }

  return {
    matched: true,
    scheme_id: matchedScheme.id,
    scheme_name: matchedScheme.name,
    scheme_type: matchedScheme.scheme_type,
    bonus_type: bonusType,
    pack_bonus: packBonus > 0 ? String(packBonus) : "",
    unit_bonus: unitBonus > 0 ? String(unitBonus) : "",
    bonus: bonusUnits > 0 ? String(bonusUnits) : "",
    bonus_product_id: matchedSlab.bonus_product_id || productId,
    bonus_product: matchedSlab.bonus_product || null,
  };
}

// Fetch the active schemes applicable to one invoice line and evaluate the
// bonus for it. One call per line (or per product change); the caller should
// cache the result per product_id + customer_id + date where it can.
//   line: { product_id, quantity?, pack_quantity?, unit_quantity?,
//           brand_id?, category_id?, pack_size?, customer_id?, date?,
//           sale_type?, is_custom_bonus?, ... }
//   product: optional product master object { brand_id, category_id, pack_size }
// Returns the evaluateTradeScheme() result; on API failure returns
// { matched: false, ..., error: <message> } so the invoice still saves.
export async function fetchBonusForLine(line, product = null) {
  const noMatch = { matched: false, scheme_id: null, scheme_name: null, pack_bonus: "", unit_bonus: "", bonus: "" };
  if (!line || !line.product_id) return noMatch;
  try {
    const params = { product_id: line.product_id };
    if (line.customer_id) params.customer_id = line.customer_id;
    if (line.date) params.date = String(line.date).slice(0, 10);
    if (line.sale_type) params.sale_type = line.sale_type;
    const { data } = await axios.get("/api/trade-schemes/active-lookup", { params });
    const schemes = Array.isArray(data?.schemes) ? data.schemes : [];
    return evaluateTradeScheme(line, schemes, product, { sale_type: line.sale_type });
  } catch (err) {
    return { ...noMatch, error: err?.response?.data?.message || err?.message || "Failed to load trade schemes." };
  }
}

// Fetch all active schemes in scope (no product filter) — for a whole
// invoice: call once per customer/date, then evaluateTradeScheme() per line.
export async function fetchActiveSchemes({ customer_id = null, date = null, sale_type = null } = {}) {
  const params = {};
  if (customer_id) params.customer_id = customer_id;
  if (date) params.date = String(date).slice(0, 10);
  if (sale_type) params.sale_type = sale_type;
  const { data } = await axios.get("/api/trade-schemes/active-lookup", { params });
  return Array.isArray(data?.schemes) ? data.schemes : [];
}

export default evaluateTradeScheme;

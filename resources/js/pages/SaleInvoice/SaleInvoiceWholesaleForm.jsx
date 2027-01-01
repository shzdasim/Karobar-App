import { useInvoiceErrors, InvoiceErrorSummary, InvoiceRowError } from "../../components/InvoiceErrors";
import useFormArrowNavigation from "@/hooks/useFormArrowNavigation.js";
import ModernDatePicker from "@/components/ModernDatePicker.jsx";
import { isAltOrCtrlKey } from "@/utils/shortcutRegistry.js";
import { ensureRowVisible, ensureRowVisibleSoon } from "@/utils/invoiceRowVisibility.js";
// /src/pages/sales/SaleInvoiceWholesaleForm.jsx - True B2B Wholesale Sale Invoice Form
import { lazy, Suspense, memo, useCallback, useEffect, useRef, useState, useMemo } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import axios from "axios";
import { IconTrash as TrashIcon, IconPlus as PlusIcon, IconCheck as CheckIcon } from "@tabler/icons-react";
import toast from "react-hot-toast";
import ProductSearchInput from "../../components/ProductSearchInput.jsx";
import TaxedItemChip from "../../components/TaxedItemChip.jsx";
import BatchSearchInput from "../../components/BatchSearchInput.jsx";
import CustomerSearch from "../../components/CustomerSearch.jsx";
import DoctorSearch from "../../components/DoctorSearch.jsx";
import { evaluateTradeScheme } from "@/Formula/TradeScheme.js";
import { recalcWholesaleItem, recalcFooter } from "../../Formula/SaleInvoice.js";
import { mapDeskOrderToInvoiceRequest } from "../Bookers/orderRequestInvoiceItems.js";
import { useTheme } from "@/context/ThemeContext";
import { getThemeButtonClasses } from "@/utils/buttonStyles";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import DistributionInvoiceHeader from "@/components/distribution/DistributionInvoiceHeader.jsx";
import ManagerPinModal from "@/components/distribution/ManagerPinModal.jsx";
import { distributionSnapshotFromCustomer, isLicenceEnforceBlock } from "@/components/distribution/licenceStatus.js";
import { useDistributionContext, useDistributionMasters } from "@/components/distribution/useDistribution.js";
import { useInvoiceDraft } from "@/hooks/useInvoiceDraft.js";
import useDirtyFormGuard from "@/hooks/useDirtyFormGuard.js";
import DraftRecoveryBanner from "@/components/DraftRecoveryBanner.jsx";
import { invoiceBaseline, invoiceFormDirty } from "@/utils/dirtyFormGuardCore.js";
import { mergeProducts, productIndex, createProductSearchCache } from "@/utils/productSearchCore.js";
import { applyOriginalAddBack, refreshRowsCurrentQuantity, isBatchListFresh } from "@/utils/batchStockFresh.js";
import { focusSoon } from "@/utils/focusSoon.js";
import { mappedRowBatches, computeUsedBatchesByRow, sameStringArray, sameProductValue } from "@/utils/invoiceRowCore.js";
import useVirtualRows from "@/hooks/useVirtualRows.js";

import { useCurrency } from "@/context/CurrencyContext.jsx";
import InvoiceDraftIndicator from "@/components/InvoiceDraftIndicator.jsx";
import PaymentAccountSelector from "../../components/PaymentAccountSelector.jsx";
import PrescriptionUploader from "@/components/PrescriptionUploader.jsx";
import LoyaltyRedeem from "@/components/LoyaltyRedeem.jsx";
import InsuranceSplitSelect, { EMPTY_INSURANCE_SELECTION } from "@/components/InsuranceSplitSelect.jsx";
import { insuranceSplit } from "@/utils/insurance.js";
import {
  effectiveLoyaltyRedeemPoints,
  isWalkInCustomerName,
  loyaltyRedeemValue,
} from "@/utils/loyalty.js";

import { clinicalWarningText, isClinicalOverrideBlock } from "@/utils/clinicalChecks.js";
import {
  effectivePaymentMethod, rememberDistributionSelection,
  rememberedDistributionSelection, shouldWarnDrawerClosed,
  DRAWER_CLOSED_WARNING,
} from "@/utils/invoiceGuards.js";
import { ATL_LABELS, normalizeAtlStatus, rateForAtl } from "@/utils/advanceTax.js";
import {
  channelWarningMessages,
  hasWholesaleCatalogPrice,
  normalizeChannelPrices,
  resolveChannelPrice,
} from "@/utils/channelPrices.js";

// Sale create/update may return channel_warnings + price_memory_updated
// (per-customer wholesale price memory). Surface both as toasts.
const showChannelPriceToasts = (data) => {
  channelWarningMessages(data).forEach((message) =>
    toast(message, { icon: "⚠️", duration: 8000 })
  );
  const updated = Number(data?.price_memory_updated || 0);
  if (updated > 0) {
    toast.success(
      `Customer wholesale price${updated === 1 ? "" : "s"} updated for ${updated} item${updated === 1 ? "" : "s"}.`
    );
  }
};
// Module 3: scheme applied on save returns line tags; show them plainly.
// (Product search modal is untouched — scheme resolves after save.)
const showSchemeToasts = (data) => {
  (data?.scheme_tags || []).forEach((tag) => {
    toast.success(
      `Scheme applied${tag.scheme_number ? ` ${tag.scheme_number}` : ""}: ${tag.label}`,
      { duration: 7000 }
    );
  });
};
const InvoiceDraftsModal = lazy(() => import("@/components/InvoiceDraftsModal.jsx"));
const PreShiftDrawerPromptModal = lazy(() => import("@/components/PreShiftDrawerPromptModal.jsx"));
const CreditOverrideModal = lazy(() => import("@/components/CreditOverrideModal.jsx"));
const DiscountOverrideModal = lazy(() => import("@/components/DiscountOverrideModal.jsx"));
const ExpiredStockOverrideModal = lazy(() => import("@/components/ExpiredStockOverrideModal.jsx"));
const RxValidationModal = lazy(() => import("@/components/RxValidationModal.jsx"));
const ClinicalCheckModal = lazy(() => import("@/components/ClinicalCheckModal.jsx"));

export const PAYMENT_METHOD_OPTIONS = [
  { value: "cash", label: "Cash" },
  { value: "card", label: "Card / POS" },
  { value: "bank_transfer", label: "Bank Transfer" },
  { value: "cheque", label: "Cheque" },
  { value: "mobile_wallet", label: "Mobile Wallet" },
  { value: "other", label: "Other" },
];

/* -------- utils -------- */
const normalizeFormLoaded = (f) => {
  const safe = { ...f };
  // Never carry a loaded invoice's CREATE idempotency key into an edit
  // (or a draft/clone): reusing it on every PUT made the second
  // changed-product edit 409 "key already used with a different payload"
  // forever. The axios interceptor mints a managed key per save action.
  delete safe.idempotency_key;
  delete safe.idempotency_payload_hash;
  safe.invoice_type = safe.invoice_type ?? "debit";
  safe.sale_type = "wholesale";
  safe.wholesale_type = safe.wholesale_type ?? "pack";
  safe.remarks = safe.remarks ?? "";
  safe.doctor_name = safe.doctor_name ?? "";
  safe.patient_name = safe.patient_name ?? "";
  safe.date = safe.date ?? new Date().toISOString().split("T")[0];
  safe.due_date = safe.due_date ?? "";
  safe.discount_percentage = safe.discount_percentage ?? "";
  safe.discount_amount = safe.discount_amount ?? "";
  safe.tax_percentage = safe.tax_percentage ?? "";
  safe.tax_amount = safe.tax_amount ?? "";
  safe.item_discount = safe.item_discount ?? "";
  safe.gross_amount = safe.gross_amount ?? "";
  safe.total = safe.total ?? "";
  safe.total_receive =
    safe.invoice_type !== "credit" && safe.total !== ""
      ? String(Math.round(Number(safe.total || 0)))
      : (safe.total_receive ?? "");
  safe.cash_given = safe.cash_given ?? "";
  safe.payment_method = safe.payment_method ?? "cash";
  safe.distribution_town_id = safe.distribution_town_id ?? "";
  safe.distribution_area_id = safe.distribution_area_id ?? "";
  safe.distribution_salesman_id = safe.distribution_salesman_id ?? "";
  safe.distribution_med_rep_id = safe.distribution_med_rep_id ?? "";
  safe.distribution_doctor_id = safe.distribution_doctor_id ?? "";
  safe.account_id = safe.account_id ?? null;
  safe.items = Array.isArray(safe.items)
    ? safe.items.map((it, idx) => {
        const isUnbatched = Boolean(it?.is_unbatched || (!it?.batch_number && it?.product_id));
        const packSize = Math.max(1, Number(it?.pack_size || it?.product?.pack_size || 1));
        const rawQty = Math.max(0, Math.floor(Number(it?.quantity || 0)));
        const rawUnitQty = Math.max(0, Math.floor(Number(it?.unit_quantity || 0)));
        const rawPackQty = Math.max(0, Number(it?.pack_quantity || 0));

        // Resolve total billed units without double-counting synced pack_quantity & unit_quantity
        let totalUnits = rawQty;
        if (totalUnits <= 0) {
          totalUnits = rawUnitQty > 0 ? rawUnitQty : Math.round(rawPackQty * packSize);
        }
        const unitQty = totalUnits;
        const packQty = packSize > 0 ? Number((totalUnits / packSize).toFixed(2)) : 0;

        const unitPrice = Number(it?.price || 0);
        const packPrice =
          it?.pack_price !== undefined && it?.pack_price !== null && Number(it.pack_price) > 0
            ? Number(it.pack_price)
            : Number((unitPrice * packSize).toFixed(2));

        const rawBonus = Math.max(0, Math.floor(Number(it?.bonus || 0)));
        const rawUnitBonus = Math.max(0, Math.floor(Number(it?.unit_bonus || 0)));
        const rawPackBonus = Math.max(0, Number(it?.pack_bonus || 0));
        let bonusQty = rawBonus;
        if (bonusQty <= 0) {
          bonusQty = rawUnitBonus > 0 ? rawUnitBonus : Math.round(rawPackBonus * packSize);
        }
        const unitBonus = bonusQty;
        const packBonus = packSize > 0 ? Number((bonusQty / packSize).toFixed(2)) : 0;

        const avgPrice = Number(it?.avg_price || it?.product?.avg_price || it?.cost_price_snapshot || 0);
        const unitPurchasePrice =
          Number(it?.unit_purchase_price || it?.product?.unit_purchase_price || 0) ||
          (Number(it?.product?.pack_purchase_price || 0) > 0
            ? Number(it.product.pack_purchase_price) / packSize
            : 0);

        return recalcWholesaleItem({
          id: it?.id ?? `row_${Date.now()}_${idx}_${Math.random().toString(36).substr(2, 9)}`,
          product_id: it?.product_id ?? "",
          product_name: it?.product_name ?? it?.product?.name ?? "",
          product: it?.product ?? null,
          pack_size: packSize,
          batch_number: it?.batch_number ?? "",
          is_unbatched: isUnbatched,
          expiry: it?.expiry ?? "",
          current_quantity: String(it?.current_quantity ?? ""),
          pack_quantity: packQty > 0 ? String(packQty) : "",
          unit_quantity: unitQty > 0 ? String(unitQty) : "",
          quantity: totalUnits,
          pack_bonus: packBonus > 0 ? String(packBonus) : "",
          unit_bonus: unitBonus > 0 ? String(unitBonus) : "",
          bonus: bonusQty > 0 ? String(bonusQty) : "",
          pack_price: packPrice > 0 ? packPrice : "",
          price: unitPrice > 0 ? unitPrice : "",
          avg_price: avgPrice > 0 ? avgPrice : "",
          unit_purchase_price: unitPurchasePrice > 0 ? unitPurchasePrice : "",
          item_discount_percentage: it?.item_discount_percentage ?? "",
          sub_total: it?.sub_total ?? "",
          is_narcotic: it?.is_narcotic ?? it?.narcotic === "yes" ?? false,
          is_custom_price: Boolean(it?.is_custom_price),
          price_source: it?.price_source || "",
          missing_wholesale_price: Boolean(it?.missing_wholesale_price),
        });
      })
    : [];
  return safe;
};

/* Perf (invoice hang at 100-300 rows, retail template): memoised
 * wholesale/distribution invoice row. The row JSX is the previous
 * inline map body verbatim (same DOM ids/classes/focus/select
 * behaviour, batch select-only untouched); only the data it closed
 * over became props. Untouched rows keep item identity
 * (handleItemChange copies the array and replaces one row), the
 * parent passes stable callbacks (latest-ref delegates), precomputed
 * usedBatches/product lookup, WeakMap-cached batch lists
 * (mappedRowBatches), and margin/cost scalars computed in the parent
 * map for the rendered slice only, so a qty/price keystroke or a
 * focused-row change re-renders only the edited row instead of all
 * rows. products identity is compared strictly: a changed picker
 * list must still reach every row's ProductSearchInput. */
const ROW_INPUT_PROPS = { autoComplete: "off", autoCapitalize: "off", autoCorrect: "off", spellCheck: false };
const zeroToEmpty = (v) => (v === 0 || v === "0" ? "" : (v ?? ""));
const formatAvailBadge = (units, packSize) => {
  if (units === "" || units === null || units === undefined) return "—";
  const u = Number(units || 0);
  const ps = Math.max(1, Number(packSize || 1));
  if (ps > 1) {
    const p = Math.floor(u / ps);
    const rem = u % ps;
    return rem > 0 ? `${p}P+${rem}U (${u})` : `${p}P (${u})`;
  }
  return String(u);
};

function wholesaleRowPropsEqual(prev, next) {
  return (
    prev.it === next.it &&
    prev.i === next.i &&
    prev.isDark === next.isDark &&
    prev.rowId === next.rowId &&
    prev.products === next.products &&
    prev.batches === next.batches &&
    prev.taxedProduct === next.taxedProduct &&
    prev.liveMargin === next.liveMargin &&
    prev.unitCost === next.unitCost &&
    prev.invalidPrice === next.invalidPrice &&
    prev.productRefs === next.productRefs &&
    prev.batchRefs === next.batchRefs &&
    prev.packQtyRefs === next.packQtyRefs &&
    prev.unitQtyRefs === next.unitQtyRefs &&
    prev.discRefs === next.discRefs &&
    prev.packBonusRefs === next.packBonusRefs &&
    prev.unitBonusRefs === next.unitBonusRefs &&
    prev.packPriceRefs === next.packPriceRefs &&
    prev.priceRefs === next.priceRefs &&
    prev.removeRow === next.removeRow &&
    prev.handleProductSelect === next.handleProductSelect &&
    prev.handleBatchSelect === next.handleBatchSelect &&
    prev.handleItemChange === next.handleItemChange &&
    prev.addRow === next.addRow &&
    prev.fetchProducts === next.fetchProducts &&
    prev.onKeyNav === next.onKeyNav &&
    prev.onFocusRow === next.onFocusRow &&
    sameStringArray(prev.rowMessages, next.rowMessages) &&
    sameStringArray(prev.usedBatches, next.usedBatches) &&
    sameProductValue(prev.productValue, next.productValue)
  );
}

export const WholesaleInvoiceRow = memo(function WholesaleInvoiceRow({
  it, i, isDark, rowId, rowMessages, productValue, taxedProduct, products,
  batches, usedBatches, liveMargin, unitCost, invalidPrice,
  productRefs, batchRefs, packQtyRefs, unitQtyRefs, discRefs,
  packBonusRefs, unitBonusRefs, packPriceRefs, priceRefs,
  removeRow, handleProductSelect, handleBatchSelect, handleItemChange, addRow,
  fetchProducts, onKeyNav, onFocusRow,
}) {
  const totalRowStockNeeded = Number(it.quantity || 0) + Number(it.bonus || 0);
  const isOverStock = it.product_id && totalRowStockNeeded > Number(it.current_quantity || 0);
  // current_quantity is the SELECTED batch's available units (or
  // unbatched stock), so qty 100 against a 64-unit batch must warn in
  // plain words at entry time — a red border alone was missed and the
  // save then failed on the server (day-mimic blocker).
  const batchStockWarning = isOverStock
    ? it.batch_number
      ? `Only ${Number(it.current_quantity || 0)} in this batch — qty ${totalRowStockNeeded} is more. Reduce qty or pick another batch.`
      : `Only ${Number(it.current_quantity || 0)} in unbatched stock — qty ${totalRowStockNeeded} is more. Reduce qty or pick a batch.`
    : "";
  return (
                        <tr
                          id={rowId}
                          data-vrow={i}
                          data-row-index={i}
                          onFocusCapture={() => onFocusRow(i)}
                          aria-invalid={rowMessages.length > 0 || undefined}
                          className={`invoice-repeater-row ${
                            rowMessages.length ? "invoice-row-invalid" : ""
                          } border-b ${isDark ? "border-slate-700/80" : "border-gray-100"}`}
                        >
                          <td className="invoice-cell-del text-center">
                            <button
                              type="button"
                              tabIndex={-1}
                              onClick={() => removeRow(i)}
                              aria-label="Remove item"
                              title="Remove item"
                              className="sale-item-action sale-item-remove"
                            >
                              <TrashIcon aria-hidden="true" />
                            </button>
                          </td>
                          <td
                            data-label="Item #"
                            className={`invoice-cell-index text-center font-semibold text-[11px] ${
                              isDark ? "text-slate-400" : "text-gray-500"
                            }`}
                          >
                            {i + 1}
                          </td>

                          {/* Product */}
                          <td data-label="Product *" className="invoice-cell-product">
                            <InvoiceRowError messages={rowMessages} />
                            <div ref={(el) => (productRefs.current[i] = el)}>
                              <ProductSearchInput
                                value={productValue}
                                onChange={(val) => handleProductSelect(i, val)}
                                onKeyDown={(e) => onKeyNav(e, i, "product")}
                                products={products}
                                onRefreshProducts={fetchProducts}
                                inputProps={ROW_INPUT_PROPS}
                              />
                            </div>
                            <TaxedItemChip product={taxedProduct} />
                            {it.price_source === "customer" && !it.is_custom_price && (
                              <span className="mt-1 inline-block rounded px-1.5 py-0.5 text-[10px] font-bold bg-amber-100 text-amber-900 dark:bg-amber-900/60 dark:text-amber-200">
                                Customer price
                              </span>
                            )}
                            {it.is_custom_price && Number(it.price) > 0 && (
                              <span className="mt-1 ml-1 inline-block rounded px-1.5 py-0.5 text-[10px] font-bold bg-blue-100 text-blue-900 dark:bg-blue-900/60 dark:text-blue-200">
                                Your price — saved for this customer
                              </span>
                            )}
                            {it.missing_wholesale_price && !(Number(it.price) > 0) && (
                              <span className="mt-1 inline-block rounded px-1.5 py-0.5 text-[10px] font-bold bg-red-100 text-red-800 dark:bg-red-900/60 dark:text-red-200">
                                No wholesale price — enter price
                              </span>
                            )}
                          </td>

                          {/* Pack Size */}
                          <td data-label="Pack Size" className="text-center">
                            <input
                              type="text"
                              readOnly
                              tabIndex={-1}
                              value={it.pack_size ?? ""}
                              placeholder="—"
                              autoComplete="off"
                              className="sale-readonly-field w-full h-7 rounded-md px-1 text-center font-mono"
                            />
                          </td>

                          {/* Batch */}
                          <td data-label="Batch">
                            <div ref={(el) => (batchRefs.current[i] = el)}>
                              <BatchSearchInput
                                value={
                                  it.batch_number
                                    ? it.batch_number
                                    : it.is_unbatched
                                    ? "[Unbatched Stock]"
                                    : ""
                                }
                                onChange={(val, batchObj) => handleBatchSelect(i, val, batchObj)}
                                batches={batches}
                                usedBatches={usedBatches}
                                onKeyDown={(e) => onKeyNav(e, i, "batch")}
                                inputProps={ROW_INPUT_PROPS}
                              />
                            </div>
                          </td>

                          {/* Expiry */}
                          <td data-label="Expiry" className="text-center">
                            <input
                              type="text"
                              value={it.expiry ? String(it.expiry).trim().slice(0, 10).replace(/^(\d{4})-(\d{2})(?:-\d{2})?$/, "$2/$1") : ""}
                              title={it.expiry ? String(it.expiry).trim().slice(0, 10) : undefined}
                              readOnly
                              size={1}
                              tabIndex={-1}
                              placeholder="—"
                              autoComplete="off"
                              className="sale-readonly-field w-full min-w-0 h-7 rounded-md px-0.5 text-center font-mono text-[10.5px]"
                            />
                          </td>

                          {/* Avail (P/U) */}
                          <td data-label="Avail (P/U)" className="text-center">
                            <input
                              type="text"
                              readOnly
                              tabIndex={-1}
                              value={formatAvailBadge(it.current_quantity, it.pack_size)}
                              title={
                                it.current_quantity
                                  ? `${it.current_quantity} total units available`
                                  : "Available stock"
                              }
                              placeholder="—"
                              autoComplete="off"
                              className={`sale-readonly-field w-full h-7 rounded-md px-1 text-center font-mono text-[10px] ${isOverStock ? "!border-red-500 !text-red-700 dark:!text-red-300 font-bold" : ""}`}
                            />
                            {batchStockWarning && (
                              <span
                                data-testid="wholesale-batch-stock-warning"
                                role="alert"
                                className="mt-1 block rounded px-1 py-0.5 text-[10px] font-bold leading-tight bg-red-100 text-red-800 dark:bg-red-900/60 dark:text-red-200"
                              >
                                {batchStockWarning}
                              </span>
                            )}
                          </td>

                          {/* Pack Qty */}
                          <td data-label="Pack Qty" className="text-center">
                            <input
                              ref={(el) => (packQtyRefs.current[i] = el)}
                              type="text"
                              name="pack_quantity"
                              inputMode="decimal"
                              placeholder="0"
                              value={zeroToEmpty(it.pack_quantity)}
                              onChange={(e) =>
                                handleItemChange(i, "pack_quantity", e.target.value)
                              }
                              autoComplete="off"
                              className={`w-full h-7 border rounded-md px-1.5 text-center font-bold ${
                                isDark
                                  ? "bg-slate-700 border-slate-500 text-slate-100"
                                  : "bg-white border-gray-300 text-gray-900"
                              } ${isOverStock ? "!border-red-500 ring-1 ring-red-400" : ""}`}
                              onKeyDown={(e) => onKeyNav(e, i, "pack_quantity")}
                              onFocus={(e) => e.target.select()}
                            />
                          </td>

                          {/* Unit Qty */}
                          <td data-label="Unit Qty" className="text-center">
                            <input
                              ref={(el) => (unitQtyRefs.current[i] = el)}
                              type="text"
                              name="unit_quantity"
                              inputMode="numeric"
                              placeholder="0"
                              value={zeroToEmpty(it.unit_quantity)}
                              onChange={(e) =>
                                handleItemChange(i, "unit_quantity", e.target.value)
                              }
                              autoComplete="off"
                              className={`w-full h-7 border rounded-md px-1.5 text-center font-bold ${
                                isDark
                                  ? "bg-slate-700 border-slate-500 text-slate-100"
                                  : "bg-white border-gray-300 text-gray-900"
                              } ${isOverStock ? "!border-red-500 ring-1 ring-red-400" : ""}`}
                              onKeyDown={(e) => onKeyNav(e, i, "unit_quantity")}
                              onFocus={(e) => e.target.select()}
                            />
                          </td>

                          {/* Disc % (Next to Quantity) */}
                          <td data-label="Disc %" className="text-center">
                            <input
                              ref={(el) => (discRefs.current[i] = el)}
                              type="text"
                              name="item_discount_percentage"
                              inputMode="decimal"
                              placeholder="0"
                              value={zeroToEmpty(it.item_discount_percentage)}
                              onChange={(e) =>
                                handleItemChange(i, "item_discount_percentage", e.target.value)
                              }
                              onBlur={(e) => {
                                const v = e.target.value;
                                if (v !== "" && v !== "-" && v !== "-.") {
                                  const num = Number(v);
                                  if (Number.isFinite(num)) {
                                    handleItemChange(
                                      i,
                                      "item_discount_percentage",
                                      num.toFixed(2)
                                    );
                                  }
                                }
                              }}
                              autoComplete="off"
                              className={`w-full h-7 border rounded-md px-1.5 text-center ${
                                isDark
                                  ? "bg-slate-700 border-slate-500 text-slate-100"
                                  : "bg-white border-gray-300 text-gray-900"
                              }`}
                              onKeyDown={(e) => onKeyNav(e, i, "disc")}
                              onFocus={(e) => e.target.select()}
                            />
                          </td>

                          {/* Pack Bonus */}
                          <td data-label="Pack Bonus" className="text-center">
                            <input
                              ref={(el) => (packBonusRefs.current[i] = el)}
                              type="text"
                              name="pack_bonus"
                              inputMode="decimal"
                              placeholder="0"
                              value={zeroToEmpty(it.pack_bonus)}
                              onChange={(e) => handleItemChange(i, "pack_bonus", e.target.value)}
                              autoComplete="off"
                              className={`w-full h-7 border rounded-md px-1.5 text-center font-semibold ${
                                Number(it.pack_bonus || 0) > 0
                                  ? isDark
                                    ? "bg-emerald-950/60 border-emerald-500 text-emerald-300"
                                    : "bg-emerald-50 border-emerald-400 text-emerald-800"
                                  : isDark
                                  ? "bg-slate-700 border-slate-500 text-slate-100"
                                  : "bg-white border-gray-300 text-gray-900"
                              } ${isOverStock ? "!border-red-500 ring-1 ring-red-400" : ""}`}
                              onKeyDown={(e) => onKeyNav(e, i, "pack_bonus")}
                              onFocus={(e) => e.target.select()}
                            />
                          </td>

                          {/* Unit Bonus */}
                          <td data-label="Unit Bonus" className="text-center">
                            <input
                              ref={(el) => (unitBonusRefs.current[i] = el)}
                              type="text"
                              name="unit_bonus"
                              inputMode="numeric"
                              placeholder="0"
                              value={zeroToEmpty(it.unit_bonus)}
                              onChange={(e) => handleItemChange(i, "unit_bonus", e.target.value)}
                              autoComplete="off"
                              className={`w-full h-7 border rounded-md px-1.5 text-center font-semibold ${
                                Number(it.unit_bonus || 0) > 0
                                  ? isDark
                                    ? "bg-emerald-950/60 border-emerald-500 text-emerald-300"
                                    : "bg-emerald-50 border-emerald-400 text-emerald-800"
                                  : isDark
                                  ? "bg-slate-700 border-slate-500 text-slate-100"
                                  : "bg-white border-gray-300 text-gray-900"
                              } ${isOverStock ? "!border-red-500 ring-1 ring-red-400" : ""}`}
                              onKeyDown={(e) => onKeyNav(e, i, "unit_bonus")}
                              onFocus={(e) => e.target.select()}
                            />
                          </td>

                          {/* Total Billed Units (Read-Only) */}
                          <td data-label="Total Units" className="text-center">
                            <input
                              type="text"
                              readOnly
                              tabIndex={-1}
                              value={
                                Number(it.quantity || 0) > 0
                                  ? `${it.quantity}${
                                      Number(it.bonus || 0) > 0 ? `+${it.bonus}` : ""
                                    }`
                                  : ""
                              }
                              placeholder="0"
                              title={
                                Number(it.bonus || 0) > 0
                                  ? `${it.quantity} billed units + ${it.bonus} bonus units = ${
                                      Number(it.quantity || 0) + Number(it.bonus || 0)
                                    } total stock units`
                                  : "Total billed units"
                              }
                              className="sale-readonly-field w-full h-7 rounded-md px-1 text-center font-mono font-bold text-[10.5px]"
                            />
                          </td>

                          {/* Pack Wholesale Price (Editable) */}
                          <td data-label="Pack Price *" className="text-center">
                            <div className="relative">
                              <input
                                ref={(el) => (packPriceRefs.current[i] = el)}
                                type="text"
                                name="pack_price"
                                aria-label={`Row ${i + 1} pack price (editable)`}
                                data-testid="wholesale-pack-price"
                                inputMode="decimal"
                                placeholder="0.00"
                                value={zeroToEmpty(it.pack_price)}
                                onChange={(e) =>
                                  handleItemChange(i, "pack_price", e.target.value)
                                }
                                onBlur={(e) => {
                                  const v = e.target.value;
                                  if (v !== "") {
                                    const num = Number(v);
                                    if (Number.isFinite(num)) {
                                      handleItemChange(i, "pack_price", num.toFixed(2));
                                    }
                                  }
                                }}
                                autoComplete="off"
                                title={
                                  it.price_source === "customer" && !it.is_custom_price
                                    ? "Customer price — remembered rate for this customer. Click and type to change it; the new rate is saved for this customer."
                                    : it.is_custom_price
                                      ? "Your wholesale pack rate — will be saved for this customer on save"
                                      : "Editable wholesale pack price — type your own rate; saved for this customer on save"
                                }
                                className={`wholesale-price-input w-full h-8 border-2 rounded-md pl-1.5 pr-5 text-right font-mono text-[13px] font-bold ${
                                  it.is_custom_price
                                    ? isDark
                                      ? "bg-amber-950/40 border-amber-500/80 text-amber-200"
                                      : "bg-amber-50/70 border-amber-400 text-amber-900"
                                    : isDark
                                    ? "bg-slate-700 border-slate-500 text-slate-100"
                                    : "bg-white border-gray-300 text-gray-900"
                                } ${
                                  invalidPrice
                                    ? "!border-red-500 ring-1 ring-red-400"
                                    : ""
                                }`}
                                onKeyDown={(e) => onKeyNav(e, i, "pack_price")}
                                onFocus={(e) => e.target.select()}
                              />
                              <span aria-hidden="true" className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-[11px] opacity-60">✎</span>
                            </div>
                          </td>

                          {/* Unit Wholesale Price (Editable) */}
                          <td data-label="Unit Price *" className="text-center">
                            <div className="relative">
                            <input
                              ref={(el) => (priceRefs.current[i] = el)}
                              type="text"
                              name="price"
                              aria-label={`Row ${i + 1} unit price (editable)`}
                              data-testid="wholesale-unit-price"
                              title={
                                it.price_source === "customer" && !it.is_custom_price
                                  ? "Customer price — remembered rate for this customer. Click and type to change it; the new rate is saved for this customer."
                                  : it.is_custom_price
                                    ? "Your wholesale unit rate — will be saved for this customer on save"
                                    : "Editable wholesale unit price — type your own rate; saved for this customer on save"
                              }
                              inputMode="decimal"
                              placeholder="0.00"
                              value={zeroToEmpty(it.price)}
                              onChange={(e) => handleItemChange(i, "price", e.target.value)}
                              onBlur={(e) => {
                                const v = e.target.value;
                                if (v !== "") {
                                  const num = Number(v);
                                  if (Number.isFinite(num)) {
                                    handleItemChange(i, "price", num.toFixed(2));
                                  }
                                }
                              }}
                              autoComplete="off"
                              className={`wholesale-price-input w-full h-8 border-2 rounded-md pl-1.5 pr-5 text-right font-mono text-[13px] font-bold ${
                                it.is_custom_price
                                  ? isDark
                                    ? "bg-amber-950/40 border-amber-500/80 text-amber-200"
                                    : "bg-amber-50/70 border-amber-400 text-amber-900"
                                  : isDark
                                  ? "bg-slate-700 border-slate-500 text-slate-100"
                                  : "bg-white border-gray-300 text-gray-900"
                              } ${
                                invalidPrice ? "!border-red-500 ring-1 ring-red-400" : ""
                              }`}
                              onKeyDown={(e) => onKeyNav(e, i, "price")}
                              onFocus={(e) => e.target.select()}
                            />
                            <span aria-hidden="true" className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-[11px] opacity-60">✎</span>
                            </div>
                          </td>

                          {/* Live Margin % (Read-Only) */}
                          <td data-label="Margin %" className="text-center">
                            {(() => {
                              const liveMrg = liveMargin;
                              const isNeg = liveMrg !== null && liveMrg < 0;
                              return (
                                <input
                                  type="text"
                                  readOnly
                                  tabIndex={-1}
                                  value={liveMrg !== null ? `${liveMrg}%` : ""}
                                  placeholder="—"
                                  title={
                                    liveMrg !== null
                                      ? `Margin from Avg Cost (${unitCost.toFixed(2)}/unit): ${liveMrg}%`
                                      : "Margin %"
                                  }
                                  className={`sale-readonly-field w-full h-7 rounded-md px-1 text-center font-mono font-bold text-[10.5px] ${
                                    isNeg
                                      ? "!bg-red-100 dark:!bg-red-950/80 !text-red-700 dark:!text-red-300 !border-red-500"
                                      : liveMrg !== null
                                      ? "!text-emerald-700 dark:!text-emerald-300"
                                      : ""
                                  }`}
                                />
                              );
                            })()}
                          </td>

                          {/* Sub Total */}
                          <td data-label="Sub Total" className="invoice-cell-subtotal text-center">
                            <input
                              type="text"
                              readOnly
                              tabIndex={-1}
                              value={it.sub_total ?? ""}
                              placeholder="0.00"
                              autoComplete="off"
                              className="sale-readonly-field sale-subtotal-field w-full h-7 rounded-md px-2 text-right font-mono"
                            />
                          </td>

                          <td className="invoice-cell-add text-center">
                            <button
                              type="button"
                              onClick={addRow}
                              aria-label="Add item"
                              title="Add item"
                              className="sale-item-action sale-item-add"
                            >
                              <PlusIcon aria-hidden="true" />
                            </button>
                          </td>
                        </tr>
  );
}, wholesaleRowPropsEqual);

export default function SaleInvoiceWholesaleForm({ saleId, onSuccess }) {
  const formArrowRef = useFormArrowNavigation(); // header fields only; grid/pickers keep their arrows
  const generateRowId = () => `row_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

  const createEmptyRow = () => ({
    id: generateRowId(),
    product_id: "",
    pack_size: "",
    batch_number: "",
    expiry: "",
    current_quantity: "",
    pack_quantity: "",
    unit_quantity: "",
    quantity: "",
    pack_bonus: "",
    unit_bonus: "",
    bonus: "",
    pack_price: "",
    price: "",
    item_discount_percentage: "",
    sub_total: "",
    is_narcotic: false,
    is_custom_price: false,
    price_source: "",
    missing_wholesale_price: false,
  });

  /* -------- state -------- */
  const [customers, setCustomers] = useState([]);
  const customersRef = useRef([]);
  // SQ4-BUG-01: idempotency key for this invoice's create (payments
  // precedent: RecordPaymentModal generates `pay-…` per payment). One fresh
  // key per new invoice; save retries (incl. credit/discount/expiry
  // overrides, which re-invoke executeSave) reuse it so the server dedups
  // them, while the next invoice gets a new key and always creates. Cleared
  // on a successful create (201 or dedup 200); kept on failure for retry.
  const saleIdemKeyRef = useRef(null);
  // Prescriptions staged on the create page (attached by the create tx).
  const prescriptionIdsRef = useRef([]);
  const getSaleIdemKey = () => {
    if (!saleIdemKeyRef.current) {
      saleIdemKeyRef.current = `sale-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
    return saleIdemKeyRef.current;
  };
  useEffect(() => {
    customersRef.current = customers;
  }, [customers]);

  // Wholesale bills belong to a named B2B customer (Malik, 2026-12-14):
  // NO walk-in/default auto-default here, and the server rejects a
  // wholesale save with a missing/walk-in/default customer (422).
  const WHOLESALE_CUSTOMER_REQUIRED =
    "Select a named wholesale customer before saving — wholesale invoices cannot be saved for Walk-In, the default customer, or with no customer.";
  const [customerError, setCustomerError] = useState(false);

  const isWalkInOrDefaultCustomer = (cust) => {
    if (!cust) return true;
    if (cust.is_default === 1 || cust.is_default === true || cust.is_default === "1") return true;
    const name = String(cust.name || "").trim();
    return !name || /walk[\s\-_]*in/i.test(name) || /^default(\s+customer)?$/i.test(name);
  };
  const findCustomer = (id, list = customersRef.current || customers) =>
    (list || []).find((c) => String(c.id) === String(id));

  const [form, setForm] = useState({
    invoice_type: "debit",
    sale_type: "wholesale",
    wholesale_type: "pack",
    customer_id: "",
    posted_number: "",
    date: new Date().toISOString().split("T")[0],
    due_date: "",
    remarks: "",
    doctor_name: "",
    doctor_id: "",
    doctor_pmdc: "",
    doctor_hospital: "",
    patient_name: "",
    discount_percentage: "",
    discount_amount: "",
    tax_percentage: "",
    tax_amount: "",
    item_discount: "",
    gross_amount: "",
    total: "",
    total_receive: "",
    cash_given: "",
    payment_method: "cash",
    account_id: null,
    distribution_town_id: "",
    distribution_area_id: "",
    distribution_salesman_id: "",
    distribution_med_rep_id: "",
    distribution_doctor_id: "",
    items: [createEmptyRow()],
  });
  const invoiceErrors = useInvoiceErrors(form.items);

  const [customerWholesalePrices, setCustomerWholesalePrices] = useState({});
  const [productDataCache, setProductDataCache] = useState({});
  const [products, setProducts] = useState([]);
  const [batchesByProduct, setBatchesByProduct] = useState({});
  const batchesByProductRef = useRef({});
  batchesByProductRef.current = batchesByProduct;
  const batchesInFlightRef = useRef({});
  // When each product's batch list was last fetched live (Batch 3:
  // batch pick may reuse a just-fetched list, never an old one).
  const batchesFetchedAtRef = useRef({});
  // Edit mode: units sold on this invoice, restored on top of warehouse
  // stock after every fresh batch fetch (see batchStockFresh.js).
  const originalBatchAddBackRef = useRef({});
  const lastStockRefreshRef = useRef(0);
  const byIdsSupportedRef = useRef(true);
  const [invalidPriceRows, setInvalidPriceRows] = useState({});
  const [receiveTouched, setReceiveTouched] = useState(false);
  const [marginPct, setMarginPct] = useState("");
  const [focusedRowIndex, setFocusedRowIndex] = useState(0);
  const [customerSearchOpen, setCustomerSearchOpen] = useState(false);
  const [selectedDoctor, setSelectedDoctor] = useState(null);
  const [doctorSearchOpen, setDoctorSearchOpen] = useState(false);
  const [originalInvoiceQuantities, setOriginalInvoiceQuantities] = useState({});
  const [drawerPrompt, setDrawerPrompt] = useState(null);
  const [customerCreditSummary, setCustomerCreditSummary] = useState(null);
  const [creditOverridePrompt, setCreditOverridePrompt] = useState(null);
  const [discountOverridePrompt, setDiscountOverridePrompt] = useState(null);
  const [expiredOverridePrompt, setExpiredOverridePrompt] = useState(null);
  const [rxPrompt, setRxPrompt] = useState(null);
  const [clinicalPrompt, setClinicalPrompt] = useState(null);
  const [licencePinPrompt, setLicencePinPrompt] = useState(null);
  const originalInvoiceMetaRef = useRef(null);
  const orderRequestIdRef = useRef(null);
  const navigate = useNavigate();
  const location = useLocation();

  const handleStartBlank = () => {
    if (draftHook?.resetToNew) draftHook.resetToNew();
    setCustomerError(false);
    setReceiveTouched(false);
    setMarginPct("");
    setInvalidPriceRows({});
    invoiceErrors.clear();
    setForm(
      normalizeFormLoaded({
        invoice_type: "debit",
        sale_type: "wholesale",
        wholesale_type: "pack",
        customer_id: "",
        posted_number: "",
        date: new Date().toISOString().split("T")[0],
        due_date: "",
        remarks: "",
        doctor_name: "",
        patient_name: "",
        discount_percentage: "",
        discount_amount: "",
        tax_percentage: "",
        tax_amount: "",
        item_discount: "",
        gross_amount: "",
        total: "",
        total_receive: "",
        cash_given: "",
        payment_method: "cash",
        account_id: null,
        distribution_town_id: "",
        distribution_area_id: "",
        distribution_salesman_id: "",
        distribution_med_rep_id: "",
        distribution_doctor_id: "",
        items: [createEmptyRow()],
      })
    );
    setTimeout(() => {
      productRefs.current[0]?.querySelector?.("input")?.focus?.();
    }, 60);
  };

  const draftHook = useInvoiceDraft({
    type: "sale_wholesale",
    form,
    setForm,
    enabled: !saleId,
    onStartBlank: () => handleStartBlank(),
    onDraftLoaded: async (loadedPayload, draft, responseData) => {
      if (Array.isArray(responseData?.products) && responseData.products.length > 0) {
        upsertProducts(responseData.products);
      }
      const loaded = normalizeFormLoaded(loadedPayload);
      if (loaded.customer_id && findCustomer(loaded.customer_id) && isWalkInOrDefaultCustomer(findCustomer(loaded.customer_id))) {
        loaded.customer_id = "";
        setCustomerError(true);
      }
      if (loaded.customer_id) {
        fetchCustomerWholesalePrices(loaded.customer_id);
      }
      await ensureProductsForItems(loaded?.items || []);
      await ensureBatchesForItems(loaded?.items || []);
      setForm(loaded);
      focusedOnce.current = true;

      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("product-search:close"));
      }

      const lastIdx = Math.max(0, (loaded?.items?.length || 1) - 1);
      let retries = 0;
      const tryFocus = () => {
        const el = packQtyRefs.current[lastIdx] || unitQtyRefs.current[lastIdx];
        if (el && typeof el.focus === "function") {
          el.focus();
          el.select?.();
          el.scrollIntoView?.({ block: "nearest" });
        } else if (retries < 10) {
          retries++;
          setTimeout(tryFocus, 50);
        }
      };
      virtualRows.ensureIndex(lastIdx);
      setTimeout(tryFocus, 60);
    },
  });

  const [guardBaseline, setGuardBaseline] = useState(null);
  const guard = useDirtyFormGuard({
    id: saleId ? `sale-wholesale-edit-${saleId}` : "sale-wholesale-create",
    label: saleId ? "Edit Wholesale Sale Invoice" : "Wholesale Sale Invoice",
    dirty: invoiceFormDirty(form, saleId ? guardBaseline : null),
    getSnapshot: () => form,
    restore: (snap) => setForm(normalizeFormLoaded(snap)),
    saveDraft: saleId ? undefined : async () => Boolean(await draftHook.saveDraft()),
  });

  // Helper: Resolve unit cost for a row using avg_price (with fallback to unit_purchase_price)
  const getRowUnitCost = (row) => {
    if (!row?.product_id) return 0;
    const productObj =
      productDataCache[row.product_id] ||
      productIndex(products).get(String(row.product_id ?? "")) ||
      row.product ||
      {};
    const packSize = Math.max(1, Number(row.pack_size || productObj?.pack_size || 1));
    // Batch purchase price wins when the line names a batch (mirrors server).
    const batchList = batchesByProduct[String(row.product_id)] || [];
    const batchRow = row.batch_number
      ? batchList.find((b) => String(b.batch_number || "").trim() === String(row.batch_number).trim())
      : null;
    const batchUnitCost = batchRow
      ? Number(batchRow.unit_purchase_price || 0) ||
        (Number(batchRow.pack_purchase_price || 0) > 0 ? Number(batchRow.pack_purchase_price) / packSize : 0)
      : 0;
    if (batchUnitCost > 0) return batchUnitCost;
    const avgPrice = Number(productObj?.avg_price || row.avg_price || 0);
    if (avgPrice > 0) return avgPrice;
    const unitPurchase =
      Number(productObj?.unit_purchase_price || row.unit_purchase_price || 0) ||
      (Number(productObj?.pack_purchase_price || 0) > 0
        ? Number(productObj.pack_purchase_price) / packSize
        : 0);
    return unitPurchase > 0 ? unitPurchase : 0;
  };

  // Helper: Compute live margin % for a row (accounts for unit/pack price, item discount %, and bonus units)
  const computeRowMargin = (row) => {
    if (!row?.product_id) return null;
    const unitPrice = Number(row.price || 0);
    const unitCost = getRowUnitCost(row);
    if (unitPrice <= 0 || unitCost <= 0) return null;
    const discPct = Number(row.item_discount_percentage || 0);
    const netUnitPrice = unitPrice * (1 - discPct / 100);
    const qty = Number(row.quantity || 0);
    const bonus = Number(row.bonus || 0);
    const subTotal = Number(row.sub_total ?? qty * netUnitPrice);
    if (qty > 0 && bonus > 0) {
      if (subTotal <= 0) return -100;
      const totalRowCost = (qty + bonus) * unitCost;
      return Number((((subTotal - totalRowCost) / subTotal) * 100).toFixed(2));
    }
    if (netUnitPrice <= 0) return -100;
    return Number((((netUnitPrice - unitCost) / netUnitPrice) * 100).toFixed(2));
  };

  // Calculate live margin % for focused row (or first populated row) and track rows with margin < 0
  useEffect(() => {
    const nextInvalid = {};
    form.items.forEach((r, idx) => {
      if (!r?.product_id) return;
      const m = computeRowMargin(r);
      if (m !== null && m < 0) {
        nextInvalid[idx] = true;
      }
    });
    setInvalidPriceRows((prev) => {
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(nextInvalid);
      return prevKeys.length === nextKeys.length && nextKeys.every((k) => prev[k])
        ? prev
        : nextInvalid;
    });

    const activeRow =
      form.items[focusedRowIndex]?.product_id
        ? form.items[focusedRowIndex]
        : form.items.find((r) => r.product_id);

    if (activeRow && activeRow.product_id && Number(activeRow.price || 0) > 0) {
      const m = computeRowMargin(activeRow);
      if (m !== null) {
        setMarginPct(String(m));
        return;
      }
    }
    setMarginPct("");
  }, [form.items, focusedRowIndex, productDataCache, products]);

  useEffect(() => {
    setMarginPct("");
    setReceiveTouched(false);
  }, [saleId]);

  // refs for grid navigation
  const productRefs = useRef([]);
  const batchRefs = useRef([]);
  const packQtyRefs = useRef([]);
  const unitQtyRefs = useRef([]);
  const packBonusRefs = useRef([]);
  const unitBonusRefs = useRef([]);
  const packPriceRefs = useRef([]);
  const priceRefs = useRef([]);
  const discRefs = useRef([]);
  const focusedOnce = useRef(false);
  const customerSelectRef = useRef(null);
  const focusCustomerSelector = () => {
    customerSelectRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    focusSoon(() => customerSelectRef.current);
  };
  const showCustomerRequired = () => {
    setCustomerError(true);
    focusCustomerSelector();
    return invoiceErrors.showMessage(WHOLESALE_CUSTOMER_REQUIRED);
  };
  const itemsScrollRef = useRef(null);
  const itemsTbodyRef = useRef(null);
  // Windowed grid above 70 rows (300-row distributor invoices):
  // slice render + spacer rows, focus kept inside the mounted window.
  const virtualRows = useVirtualRows({ count: form.items.length, containerRef: itemsScrollRef, tbodyRef: itemsTbodyRef, estimatedRowHeight: 45 });

  /* -------- effects -------- */
  useEffect(() => {
    (async () => {
      await Promise.all([fetchCustomers(), fetchProducts()]);
      if (saleId) {
        await fetchSale();
      } else if (location.state?.fromOrderRequest || new URLSearchParams(window.location.search).get("order_request_id")) {
        // PO-receive mirror: the order lines normally arrive in location.state
        // (OrderRequests handleConvert), but a refresh loses state — then
        // refetch the order by ?order_request_id= and map its `lines` the
        // same way, exactly like PurchaseInvoice/Create refetches a PO receipt.
        let reqData = location.state?.fromOrderRequest || null;
        if (!reqData) {
          const orderId = new URLSearchParams(window.location.search).get("order_request_id");
          try {
            const { data } = await axios.get(`/api/booker/desk/order-requests/${orderId}`);
            reqData = mapDeskOrderToInvoiceRequest(data);
          } catch (e) {
            toast.error("Could not load the order request — the invoice opened blank.");
          }
        }
        if (reqData) {
          orderRequestIdRef.current = reqData.order_request_id || null;
          if (reqData.customer?.id) {
            setCustomers((prev) => {
              const exists = prev.some((c) => String(c.id) === String(reqData.customer.id));
              return exists ? prev : [reqData.customer, ...prev];
            });
          }
          const loaded = normalizeFormLoaded({
            invoice_type: "credit",
            sale_type: "wholesale",
            wholesale_type: "pack",
            customer_id:
              reqData.customer_id &&
              !(reqData.customer && isWalkInOrDefaultCustomer(reqData.customer))
                ? reqData.customer_id
                : "",
            date: new Date().toISOString().split("T")[0],
            remarks: reqData.notes
              ? `Order ${reqData.reference || ""} — ${reqData.notes}`.trim()
              : reqData.reference
                ? `Order ${reqData.reference}`
                : "",
            items: Array.isArray(reqData.items) && reqData.items.length ? reqData.items : [createEmptyRow()],
          });
          if (loaded.customer_id) {
            fetchCustomerWholesalePrices(loaded.customer_id);
          }
          await ensureProductsForItems(loaded.items);
          const batchMap = await ensureBatchesForItems(loaded.items);
          loaded.items = loaded.items.map((it) => {
            if (!it.product_id) return it;
            const bList = batchMap[String(it.product_id)] || [];
            const picked = bList.find((b) => b.is_fefo_recommended) || bList[0] || null;
            if (!picked) return it;
            return recalcWholesaleItem({
              ...it,
              batch_number: picked.is_unbatched ? "" : (picked.batch_number || ""),
              is_unbatched: Boolean(picked.is_unbatched),
              expiry: picked.expiry || picked.expiry_date || "",
              current_quantity: String(picked.available_units ?? ""),
            });
          });
          setForm(recalcFooter(loaded));
          focusedOnce.current = true;
        }
      }
      // focus first product on brand new form (unless resuming a draft from URL)
      setTimeout(() => {
        const params = new URLSearchParams(window.location.search);
        const hasDraftInUrl = Boolean(params.get("draft_id"));
        if (hasDraftInUrl) {
          focusedOnce.current = true;
          return;
        }
        if (!focusedOnce.current && !saleId) {
          productRefs.current[0]?.querySelector?.("input")?.focus?.();
          focusedOnce.current = true;
        }
      }, 60);
    })();
  }, [saleId]);

  // Alt+S save
  useEffect(() => {
    const handle = (e) => {
      if (isAltOrCtrlKey(e, "s")) {
        e.preventDefault();
        handleSubmit(e);
      }
    };
    document.addEventListener("keydown", handle);
    return () => document.removeEventListener("keydown", handle);
  }, [form]);

  // Ctrl+O doctor search
  useEffect(() => {
    const handle = (e) => {
      if (isAltOrCtrlKey(e, "o")) {
        e.preventDefault();
        setDoctorSearchOpen(true);
      }
    };
    document.addEventListener("keydown", handle);
    return () => document.removeEventListener("keydown", handle);
  }, []);

  // Doctor picker: fills doctor_id / name / PMDC / hospital.
  const handleDoctorSelect = (doctor) => {
    if (!doctor) return;
    setSelectedDoctor(doctor);
    setForm((f) => ({
      ...f,
      doctor_id: doctor.id || "",
      doctor_name: doctor.name || "",
      doctor_pmdc: doctor.pmdc_number || "",
      doctor_hospital: doctor.hospital_clinic || doctor.hospital || "",
    }));
    setDoctorSearchOpen(false);
  };
  const handleClearDoctor = () => {
    setSelectedDoctor(null);
    setForm((f) => ({ ...f, doctor_id: "", doctor_name: "", doctor_pmdc: "", doctor_hospital: "" }));
  };

  // Trade scheme auto-apply: re-evaluate the bonus when a row's product or
  // quantity changes. Manual bonus edits set is_custom_bonus so they are kept.
  // Perf: the active-lookup response (schemes list) is cached per
  // product+customer+date+sale_type for the life of the form — quantity
  // keystrokes re-evaluate locally via evaluateTradeScheme instead of
  // refetching per keystroke (identical params/evaluation to
  // fetchBonusForLine; failures are evicted, never cached). A per-row
  // sequence token drops stale results when qty/product changes again
  // before an earlier lookup resolves.
  const schemeLookupCacheRef = useRef(new Map());
  const schemeSeqRef = useRef({});
  const fetchBonusCached = async (line, productObj) => {
    const key = [line.product_id, line.customer_id ?? "", String(line.date || "").slice(0, 10), line.sale_type || ""].join("|");
    let pending = schemeLookupCacheRef.current.get(key);
    if (!pending) {
      const params = { product_id: line.product_id };
      if (line.customer_id) params.customer_id = line.customer_id;
      if (line.date) params.date = String(line.date).slice(0, 10);
      if (line.sale_type) params.sale_type = line.sale_type;
      pending = axios
        .get("/api/trade-schemes/active-lookup", { params })
        .then(({ data }) => (Array.isArray(data?.schemes) ? data.schemes : []));
      if (schemeLookupCacheRef.current.size >= 500) {
        schemeLookupCacheRef.current.delete(schemeLookupCacheRef.current.keys().next().value);
      }
      schemeLookupCacheRef.current.set(key, pending);
      pending.catch(() => {
        if (schemeLookupCacheRef.current.get(key) === pending) schemeLookupCacheRef.current.delete(key);
      });
    }
    try {
      const schemes = await pending;
      return evaluateTradeScheme(line, schemes, productObj, { sale_type: line.sale_type });
    } catch (err) {
      return {
        matched: false, scheme_id: null, scheme_name: null,
        pack_bonus: "", unit_bonus: "", bonus: "",
        error: err?.response?.data?.message || err?.message || "Failed to load trade schemes.",
      };
    }
  };
  const applySchemeToRow = async (index, row) => {
    if (!row?.product_id || row.is_custom_bonus) return;
    const seq = (schemeSeqRef.current[index] || 0) + 1;
    schemeSeqRef.current[index] = seq;
    const result = await fetchBonusCached(
      { ...row, customer_id: form.customer_id, date: form.date, sale_type: "wholesale" },
      productDataCache[row.product_id] || null
    );
    if (result?.error) return;
    if (schemeSeqRef.current[index] !== seq) return; // superseded by a newer edit
    setForm((prev) => {
      const items = [...prev.items];
      if (!items[index] || items[index].is_custom_bonus) return prev;
      // Row removed/replaced while the lookup was in flight: never land
      // one product's bonus on another product's row.
      if (String(items[index].product_id ?? "") !== String(row.product_id ?? "")) return prev;
      items[index] = {
        ...items[index],
        pack_bonus: result.pack_bonus ?? "",
        unit_bonus: result.unit_bonus ?? "",
        bonus: result.bonus ?? "",
        applied_scheme_id: result.scheme_id,
        applied_scheme_name: result.scheme_name,
      };
      return { ...prev, items };
    });
  };

  /* -------- helpers -------- */
  const asISODate = (s) => {
    if (!s) return "";
    const d = new Date(s);
    if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
    const m = /^(\d{2})[\/-](\d{2})[\/-](\d{4})$/.exec(String(s));
    if (m) return `${m[3]}-${m[2]}-${m[1]}`;
    return String(s);
  };
  const sanitizeNumberInput = (value, allowDecimal = false, allowNegative = false) => {
    if (value === "") return "";
    const sign = allowNegative ? "-?" : "";
    const regex = allowDecimal
      ? new RegExp(`^${sign}\\d*\\.?\\d*$`)
      : new RegExp(`^${sign}\\d*$`);
    if (regex.test(value)) return value;
    return value.slice(0, -1);
  };
  const eqId = (a, b) => String(a ?? "") === String(b ?? "");
  // zeroToEmpty / formatAvailBadge hoisted to module level (memo row).

  const { isDark, theme } = useTheme();
  const { isPharmacy, rxEnforcementMode, loyalty: loyaltySettings, advanceTax: advanceTaxSettings } = useSaleSystem();
  const distribution = useDistributionContext();
  const distributionMode = distribution.hasDistribution;
  // Remember distribution customer/town/salesman for the next bill.
  useEffect(() => {
    if (!distributionMode || saleId || !form.customer_id) return;
    const cust = (customers || []).find((c) => String(c.id) === String(form.customer_id));
    rememberDistributionSelection({
      customer_id: form.customer_id,
      customer_name: cust?.name || "",
      distribution_town_id: form.distribution_town_id,
      distribution_area_id: form.distribution_area_id,
      distribution_salesman_id: form.distribution_salesman_id,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [distributionMode, saleId, form.customer_id, form.distribution_town_id,
    form.distribution_area_id, form.distribution_salesman_id]);
  // Restore last distribution customer/town/salesman on a new bill.
  const distributionRestoredRef = useRef(false);
  useEffect(() => {
    if (!distributionMode || saleId || distributionRestoredRef.current) return;
    distributionRestoredRef.current = true;
    const remembered = rememberedDistributionSelection();
    if (!remembered) return;
    setCustomers((prev) => prev.some((c) => String(c.id) === String(remembered.customer_id))
      ? prev
      : [{ id: remembered.customer_id, name: remembered.customer_name || `Customer #${remembered.customer_id}` }, ...prev]);
    setForm((prev) => (prev.customer_id ? prev : {
      ...prev,
      customer_id: remembered.customer_id,
      distribution_town_id: remembered.distribution_town_id || "",
      distribution_area_id: remembered.distribution_area_id || "",
      distribution_salesman_id: remembered.distribution_salesman_id || "",
    }));
  }, [distributionMode, saleId]);
  const {
    towns: distributionTowns, salesmen: distributionSalesmen,
    medReps: distributionMedReps, doctors: distributionDoctors,
  } = useDistributionMasters(distributionMode);
  const [loyaltyRedeemPoints, setLoyaltyRedeemPoints] = useState(0);
  // Advance tax u/s 236H: per-bill mode override (null = Settings default).
  const [advanceTaxModeOverride, setAdvanceTaxModeOverride] = useState(null);
  const [insuranceSelection, setInsuranceSelection] = useState(EMPTY_INSURANCE_SELECTION);

  const themeColors = useMemo(() => {
    if (!theme) {
      return {
        primary: "#3b82f6",
        primaryHover: "#2563eb",
        secondary: "#8b5cf6",
        secondaryHover: "#7c3aed",
        danger: "#ef4444",
        dangerHover: "#dc2626",
      };
    }
    return {
      primary: theme.primary_color || "#3b82f6",
      primaryHover: theme.primary_hover || "#2563eb",
      secondary: theme.secondary_color || "#8b5cf6",
      secondaryHover: theme.secondary_hover || "#7c3aed",
      danger: theme.danger_color || "#ef4444",
      dangerHover: "#dc2626",
    };
  }, [theme]);

  const buttonStyle = theme?.button_style || "modern";
  const getButtonClasses = useMemo(
    () => getThemeButtonClasses(buttonStyle, themeColors, isDark),
    [buttonStyle, themeColors, isDark]
  );
  const btnPrimary = getButtonClasses.primary;

  const { formatCurrency } = useCurrency();
  const billTotal = Math.round(Number(form.total || 0));
  // Loyalty redemption (new sales only — editing an invoice must not
  // redeem twice). The redeem value reduces the amount due; total_receive
  // stays money actually received and never includes points.
  // Insurance split (gap #7): patient pays the co-pay share only.
  const insuranceSplitNow = insuranceSelection.policy_id
    ? insuranceSplit(billTotal, insuranceSelection.policy)
    : { patient_amount: billTotal, insurer_amount: 0 };
  const patientAmount = insuranceSplitNow.patient_amount;
  // Money due for a given bill total: patient share minus loyalty
  // value (retail parity). Every total_receive recalc goes through
  // this so the insurer share can never leak into money received.
  const moneyDueForTotal = (totalNum, loyaltyAmt = loyaltyRedeemAmount) =>
    Math.max(0, (insuranceSelection.policy_id
      ? insuranceSplit(Math.round(Number(totalNum) || 0), insuranceSelection.policy).patient_amount
      : Math.round(Number(totalNum) || 0)) - loyaltyAmt);
  const handleInsuranceChange = (selection) => {
    setInsuranceSelection(selection);
    if (form.invoice_type !== "credit") {
      setForm((prev) => ({
        ...prev,
        total_receive: String(Math.max(0, (selection.policy_id
          ? insuranceSplit(Math.round(Number(prev.total || 0)), selection.policy).patient_amount
          : Math.round(Number(prev.total || 0))) - loyaltyRedeemAmount)),
      }));
    }
  };
  const loyaltyPoints = saleId
    ? 0
    : effectiveLoyaltyRedeemPoints(loyaltyRedeemPoints, {
        billTotal: patientAmount,
        settings: loyaltySettings,
      });
  const loyaltyRedeemAmount = Math.min(
    patientAmount, loyaltyRedeemValue(loyaltyPoints, loyaltySettings));
  const handleLoyaltyPointsChange = (pts) => {
    setLoyaltyRedeemPoints(pts);
    if (form.invoice_type !== "credit") {
      const amt = loyaltyRedeemValue(
        effectiveLoyaltyRedeemPoints(pts, { billTotal: patientAmount, settings: loyaltySettings }),
        loyaltySettings
      );
      setForm((prev) => ({
        ...prev,
        total_receive: String(moneyDueForTotal(prev.total, amt)),
      }));
    }
  };
  // Advance tax 236H sync: rate follows the customer's ATL status,
  // mode follows Settings unless overridden on this bill. The Formula
  // adds charge-mode tax to the total; absorb only records it. An
  // existing invoice's tax is preserved if the feature was switched off.
  const advanceCustomer = (customers || []).find(
    (c) => String(c.id) === String(form.customer_id));
  const advanceAtlStatus = normalizeAtlStatus(advanceCustomer?.atl_status);
  const advanceMode = advanceTaxModeOverride
    || advanceTaxSettings?.wholesaleMode || "charge";
  const advanceRate = advanceTaxSettings?.enabled && advanceMode !== "none"
    ? rateForAtl(advanceTaxSettings, advanceAtlStatus) : 0;
  useEffect(() => {
    setForm((prev) => {
      if (!advanceTaxSettings?.enabled && Number(prev.advance_tax_amount || 0) > 0) {
        return prev; // preserve existing invoice tax
      }
      const nextMode = advanceRate > 0 ? advanceMode : (advanceMode === "none" ? "none" : null);
      if (Number(prev.advance_tax_rate || 0) === advanceRate
        && (prev.advance_tax_mode || null) === nextMode) return prev;
      const next = recalcFooter(
        { ...prev, advance_tax_rate: advanceRate, advance_tax_mode: nextMode }, "items");
      if (prev.invoice_type === "credit") next.total_receive = prev.total_receive;
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [advanceRate, advanceMode, advanceTaxSettings?.enabled, form.customer_id]);
  const cashGivenNum = form.cash_given !== "" && form.cash_given !== undefined ? Number(form.cash_given) : null;
  const payableAfterLoyalty = Math.max(0, patientAmount - loyaltyRedeemAmount);
  const changeToReturn =
    form.invoice_type === "credit"
      ? cashGivenNum !== null && Number(form.total_receive || 0) < cashGivenNum
        ? cashGivenNum - Number(form.total_receive || 0)
        : 0
      : cashGivenNum !== null && cashGivenNum > payableAfterLoyalty
      ? cashGivenNum - payableAfterLoyalty
      : 0;
  const remainingDue = Math.max(0, payableAfterLoyalty - Math.round(Number(form.total_receive || 0)));
  const excessCredit =
    form.invoice_type === "credit" && Math.round(Number(form.total_receive || 0)) > payableAfterLoyalty
      ? Math.round(Number(form.total_receive || 0)) - payableAfterLoyalty
      : 0;

  // Total packs & units summary across the invoice
  const invoiceQtySummary = useMemo(() => {
    let totalPacks = 0;
    let totalLooseUnits = 0;
    let totalBilledUnits = 0;
    let totalPackBonus = 0;
    let totalUnitBonus = 0;
    let totalBonusUnits = 0;
    for (const it of form.items) {
      if (!it.product_id) continue;
      const ps = Math.max(1, Number(it.pack_size || 1));
      const billedU = Math.max(0, Math.floor(Number(it.quantity || 0)));
      const bonusU = Math.max(0, Math.floor(Number(it.bonus || 0)));
      totalBilledUnits += billedU;
      totalPacks += ps > 1 ? Math.floor(billedU / ps) : 0;
      totalLooseUnits += ps > 1 ? billedU % ps : billedU;
      totalBonusUnits += bonusU;
      totalPackBonus += ps > 1 ? Math.floor(bonusU / ps) : 0;
      totalUnitBonus += ps > 1 ? bonusU % ps : bonusU;
    }
    return {
      totalPacks,
      totalLooseUnits,
      totalBilledUnits,
      totalPackBonus,
      totalUnitBonus,
      totalBonusUnits,
    };
  }, [form.items]);

  const handleCashGivenChange = (raw) => {
    const val = sanitizeNumberInput(raw, true, false);
    const givenNum = Number(val || 0);
    const totalNum = Math.round(Number(form.total || 0));

    setForm((prev) => {
      const next = { ...prev, cash_given: val };
      if (prev.invoice_type !== "credit") {
        next.total_receive = String(moneyDueForTotal(totalNum));
      } else {
        if (val === "") {
          next.total_receive = "";
        } else {
          next.total_receive = String(givenNum);
        }
        setReceiveTouched(true);
      }
      return next;
    });
  };

  /* -------- data -------- */
  const fetchCustomers = async () => {
    try {
      const res = await axios.get("/api/customers/search", { params: { limit: 50 } });
      let list = Array.isArray(res.data?.data) ? res.data.data : Array.isArray(res.data) ? res.data : [];
      list = list.slice().sort((a, b) => (a?.id ?? 0) - (b?.id ?? 0));
      setCustomers(list);
      customersRef.current = list;
      // Wholesale never auto-picks Walk-In/default. If a resumed draft
      // carried one before the customer list arrived, clear it so a
      // named customer must be chosen before saving.
      setForm((prev) => {
        if (prev.customer_id && findCustomer(prev.customer_id, list) && isWalkInOrDefaultCustomer(findCustomer(prev.customer_id, list))) {
          setCustomerError(true);
          return { ...prev, customer_id: "" };
        }
        return prev;
      });
    } catch {}
  };

  // Cached + deduped search merged into a capped list (invoice products
  // never evicted; unchanged results keep array identity = no re-render).
  const productSearchCacheRef = useRef(null);
  if (!productSearchCacheRef.current) productSearchCacheRef.current = createProductSearchCache();
  const formItemsRef = useRef([]);
  formItemsRef.current = form.items || [];
  const fetchProducts = async (q = "", opts = {}) => {
    try {
      const list = await productSearchCacheRef.current.get(q, async () => {
        const { data } = await axios.get("/api/products/search", { params: { q, limit: 30 } });
        return Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      }, opts);
      setProducts((prev) =>
        mergeProducts(prev, list, { keepIds: formItemsRef.current.map((it) => it?.product_id) })
      );
    } catch {}
  };

  // Always fetch live stock (Malik 2026-12-19): the old forever-cache
  // meant a purchase invoice adding units never reached an open sale
  // form, even on re-select. In-flight calls for the same product are
  // deduped; the state copy only feeds the batch dropdown rendering.
  const fetchBatches = async (productId) => {
    if (!productId) return [];
    const key = String(productId);
    if (batchesInFlightRef.current[key]) return batchesInFlightRef.current[key];
    const request = fetchBatchesLive(productId, key);
    batchesInFlightRef.current[key] = request;
    try {
      return await request;
    } finally {
      if (batchesInFlightRef.current[key] === request) {
        delete batchesInFlightRef.current[key];
      }
    }
  };

  const fetchBatchesLive = async (productId, key) => {
    const normalizeBatch = (b) => ({
      id: b?.id,
      batch_number: String(b?.batch_number ?? b?.batch ?? b?.number ?? "").trim(),
      expiry: b?.expiry ?? b?.expiration_date ?? b?.expiry_date ?? "",
      expiry_date: b?.expiry_date ?? b?.expiry ?? "",
      available_units: Number(b?.available_units ?? b?.available_quantity ?? b?.quantity ?? 0),
      pack_size: Number(b?.pack_size ?? 0),
      unit_sale_price: b?.unit_sale_price != null ? Number(b.unit_sale_price) : null,
      pack_sale_price: b?.pack_sale_price != null ? Number(b.pack_sale_price) : null,
      whole_sale_unit_price: b?.whole_sale_unit_price != null ? Number(b.whole_sale_unit_price) : null,
      whole_sale_pack_price: b?.whole_sale_pack_price != null ? Number(b.whole_sale_pack_price) : null,
      unit_purchase_price: b?.unit_purchase_price != null ? Number(b.unit_purchase_price) : null,
      pack_purchase_price: b?.pack_purchase_price != null ? Number(b.pack_purchase_price) : null,
      is_expired: Boolean(b?.is_expired || (b?.expiry_date && b?.expiry_date < new Date().toISOString().slice(0, 10))),
      is_fefo_recommended: Boolean(b?.is_fefo_recommended),
      is_unbatched: Boolean(b?.is_unbatched),
    });
    try {
      const res = await axios.get(`/api/products/${productId}/batches?include_unbatched=1`);
      const raw = Array.isArray(res.data) ? res.data : [];
      let list = raw
        .map(normalizeBatch)
        .filter((x) => (x.batch_number || x.is_unbatched) && x.available_units > 0);

      const headerUnbatched = Number(res.headers?.["x-unbatched-units"] ?? 0);
      const totalHeader = Number(res.headers?.["x-total-units"] ?? 0);
      const batchedHeader = Number(res.headers?.["x-batched-units"] ?? 0);
      const calculatedUnbatched =
        headerUnbatched > 0
          ? headerUnbatched
          : totalHeader > 0
          ? Math.max(0, totalHeader - batchedHeader)
          : 0;

      if (calculatedUnbatched > 0 && !list.some((x) => x.is_unbatched)) {
        list.push({
          id: null,
          batch_number: "",
          expiry: "",
          expiry_date: "",
          available_units: calculatedUnbatched,
          pack_size: 0,
          is_expired: false,
          is_fefo_recommended: false,
          is_unbatched: true,
        });
      }

      list = applyOriginalAddBack(
        list,
        originalBatchAddBackRef.current[key],
        batchesByProductRef.current[key] || []
      );
      batchesFetchedAtRef.current[key] = Date.now();
      setBatchesByProduct((m) => ({ ...m, [key]: list }));
      return list;
    } catch {
      // Keep the last known stock on a network hiccup instead of
      // wiping Avail to zero mid-invoice.
      return batchesByProductRef.current[key] || [];
    }
  };

  // Live Avail refresh (Malik 2026-12-19): stock bought on a purchase
  // invoice while this sale form stays open must show up here without
  // re-selecting. Returning to the window/tab refetches batches for the
  // products on the form and updates only each row's Avail field.
  const refreshAvailableQuantities = async () => {
    const now = Date.now();
    if (now - lastStockRefreshRef.current < 1500) return;
    lastStockRefreshRef.current = now;
    const ids = Array.from(
      new Set((formItemsRef.current || []).map((it) => it?.product_id).filter(Boolean))
    );
    if (!ids.length) return;
    const batchMap = {};
    await Promise.all(
      ids.map(async (pid) => {
        batchMap[String(pid)] = await fetchBatches(pid);
      })
    );
    setForm((prev) => {
      const items = refreshRowsCurrentQuantity(prev.items, batchMap);
      return items === prev.items ? prev : { ...prev, items };
    });
  };

  useEffect(() => {
    const onReturn = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      refreshAvailableQuantities();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);


  const fetchSale = async () => {
    originalBatchAddBackRef.current = {};
    const res = await axios.get(`/api/sale-invoices/${saleId}`);
    originalInvoiceMetaRef.current = {
      created_at: res.data.created_at,
      date: res.data.date,
      payment_method: res.data.payment_method,
      invoice_type: res.data.invoice_type,
      total_receive: res.data.total_receive,
      total: res.data.total,
    };
    const loaded = normalizeFormLoaded(res.data);
    const loadedCustomer = res.data?.customer || findCustomer(loaded.customer_id);
    if (loaded.customer_id && loadedCustomer && isWalkInOrDefaultCustomer(loadedCustomer)) {
      loaded.customer_id = "";
      setCustomerError(true);
      invoiceErrors.showMessage(WHOLESALE_CUSTOMER_REQUIRED);
    }
    if (res.data?.customer?.id) {
      setCustomers((prev) => {
        const exists = prev.some((c) => String(c.id) === String(res.data.customer.id));
        return exists ? prev : [res.data.customer, ...prev];
      });
    }
    if (distributionMode && loaded.customer_id && !loaded.distribution_town_id && !loaded.distribution_salesman_id) {
      Object.assign(loaded, distributionSnapshotFromCustomer(res.data?.customer || loadedCustomer));
    }
    const tr = Math.round(Number(loaded?.total_receive ?? 0));
    const tt = Math.round(Number(loaded?.total ?? 0));
    const shouldSync = loaded?.invoice_type !== "credit" || loaded?.total_receive === "" || tr === tt;

    if (loaded.customer_id) {
      fetchCustomerWholesalePrices(loaded.customer_id);
    }

    await ensureProductsForItems(loaded?.items || []);
    const batchMap = await ensureBatchesForItems(loaded?.items || []);

    if (saleId && Array.isArray(loaded?.items)) {
      const originalQtys = {};
      const addBackMap = {};
      loaded.items = loaded.items.map((item, idx) => {
        if (!item.product_id) return item;
        const origUnits = Number(item.quantity || 0) + Number(item.bonus || 0);
        originalQtys[idx] = {
          product_id: item.product_id,
          quantity: item.quantity,
          bonus: item.bonus,
          total_units: origUnits,
          pack_size: item.pack_size,
        };

        const pKey = String(item.product_id);
        (addBackMap[pKey] = addBackMap[pKey] || []).push({
          quantity: origUnits,
          batch_number: item.batch_number || "",
          is_unbatched: Boolean(item.is_unbatched),
          expiry: item.expiry || "",
        });
        const batchList = batchMap[pKey] || batchesByProduct[pKey] || [];

        let matchingBatch = null;
        if (item.is_unbatched) {
          matchingBatch = batchList.find((b) => b.is_unbatched);
        } else if (item.batch_number) {
          matchingBatch = batchList.find(
            (b) => String(b.batch_number).trim() === String(item.batch_number).trim()
          );
        }

        const warehouseUnits = Number(matchingBatch?.available_units ?? 0);
        const effectiveAvailableUnits = warehouseUnits + origUnits;

        setBatchesByProduct((m) => {
          const list = m[pKey] || [];
          const exists = list.some((b) =>
            item.is_unbatched
              ? b.is_unbatched
              : String(b.batch_number).trim() === String(item.batch_number).trim()
          );
          if (exists) {
            return {
              ...m,
              [pKey]: list.map((b) => {
                const isMatch = item.is_unbatched
                  ? b.is_unbatched
                  : String(b.batch_number).trim() === String(item.batch_number).trim();
                return isMatch
                  ? { ...b, available_units: Number(b.available_units || 0) + origUnits }
                  : b;
              }),
            };
          } else {
            return {
              ...m,
              [pKey]: [
                ...list,
                {
                  id: null,
                  batch_number: item.is_unbatched ? "" : item.batch_number,
                  expiry: item.expiry || "",
                  expiry_date: item.expiry || "",
                  available_units: effectiveAvailableUnits,
                  pack_size: Number(item.pack_size || 0),
                  is_expired: false,
                  is_fefo_recommended: false,
                  is_unbatched: Boolean(item.is_unbatched),
                },
              ],
            };
          }
        });

        return {
          ...item,
          current_quantity: String(effectiveAvailableUnits),
        };
      });
      originalBatchAddBackRef.current = addBackMap;
      setOriginalInvoiceQuantities(originalQtys);
    }

    setForm(loaded);
    setGuardBaseline(invoiceBaseline(loaded));
    setReceiveTouched(!shouldSync);
  };

  // Fetch this customer's remembered wholesale prices (price memory is
  // wholesale-only) and apply price + discount to rows the user has not
  // manually overridden on this invoice.
  const fetchCustomerWholesalePrices = async (customerId) => {
    if (!customerId) return;
    let prices = null;
    try {
      const res = await axios.get(`/api/customers/${customerId}/channel-prices`, {
        params: { channel: "wholesale" },
      });
      prices = normalizeChannelPrices(res.data);
    } catch {
      // Older backend without channel-prices: fall back to the legacy
      // contracted wholesale price list (pack price only, no discount).
      try {
        const res = await axios.get(`/api/customers/${customerId}/whole-sale-prices`);
        prices = normalizeChannelPrices(
          (Array.isArray(res.data) ? res.data : []).map((item) => ({
            product_id: item.product_id,
            pack_price: item.pack_price,
            source: "customer",
          }))
        );
      } catch (error) {
        console.error("Failed to fetch customer wholesale prices:", error);
        setCustomerWholesalePrices({});
        return;
      }
    }
    setCustomerWholesalePrices(prices);

    setForm((prev) => {
      if (!Array.isArray(prev.items) || prev.items.length === 0) return prev;
      let changed = false;
      const nextItems = prev.items.map((it) => {
        if (!it.product_id || it.is_custom_price) return it;
        const entry = prices[String(it.product_id)];
        const resolved = resolveChannelPrice(entry, it.pack_size);
        if (!resolved) {
          // Previous customer's remembered price no longer applies.
          if (it.price_source === "customer") {
            changed = true;
            return { ...it, price_source: "" };
          }
          return it;
        }
        changed = true;
        return recalcWholesaleItem(
          {
            ...it,
            pack_price: resolved.pack_price,
            price: resolved.price,
            item_discount_percentage:
              entry.discount_percentage != null
                ? entry.discount_percentage
                : it.item_discount_percentage,
            price_source: "customer",
            missing_wholesale_price: false,
          },
          null
        );
      });
      if (!changed) return prev;
      let updated = recalcFooter({ ...prev, items: nextItems }, "items");
      if (prev.invoice_type !== "credit") updated.total_receive = String(moneyDueForTotal(updated.total));
      return updated;
    });
  };

  /* -------- handlers -------- */
  const handleInvoiceTypeChange = (type) => {
    setForm((prev) => {
      const next = { ...prev, invoice_type: type };
      // A walk-in/default customer is never valid on wholesale, cash or credit.
      if (next.customer_id && findCustomer(next.customer_id) && isWalkInOrDefaultCustomer(findCustomer(next.customer_id))) {
        next.customer_id = "";
        setCustomerError(true);
      }
      if (type === "credit") {
        next.total_receive = "";
        setReceiveTouched(true);
      } else {
        setReceiveTouched(false);
        next.total_receive = String(moneyDueForTotal(next.total));
      }
      return next;
    });
  };

  const handleCustomerChange = (customerId, customerObj = null) => {
    const cust = customerObj || (customers || []).find((c) => String(c.id) === String(customerId));
    if (customerId && cust && isWalkInOrDefaultCustomer(cust)) {
      showCustomerRequired();
      return;
    }
    if (customerId) setCustomerError(false);
    if (customerObj?.id) {
      setCustomers((prev) => {
        const exists = prev.some((c) => String(c.id) === String(customerObj.id));
        return exists ? prev : [customerObj, ...prev];
      });
    }
    const creditDays = Number(cust?.wholesale_credit_days ?? cust?.credit_days ?? 0);
    let autoDueDate = undefined;
    if (creditDays > 0 && form.date) {
      const d = new Date(form.date);
      if (!isNaN(d.getTime())) {
        d.setDate(d.getDate() + creditDays);
        autoDueDate = d.toISOString().split("T")[0];
      }
    }
    setForm((prev) => {
      const next = {
        ...prev,
        customer_id: customerId,
        ...(autoDueDate ? { due_date: autoDueDate } : {}),
        // Distribution snapshot: town/area/salesman auto-filled from the
        // customer, editable in the header before saving.
        ...(distributionMode
          ? customerId
            ? distributionSnapshotFromCustomer(cust)
            : { distribution_town_id: "", distribution_area_id: "", distribution_salesman_id: "" }
          : {}),
      };
      if (customerId) {
        fetchCustomerWholesalePrices(customerId);
        setTimeout(() => {
          if (!prev.items[0]?.product_id) {
            productRefs.current[0]?.querySelector?.("input")?.focus?.();
          }
        }, 100);
      } else {
        setCustomerWholesalePrices({});
      }
      return next;
    });
  };

  useEffect(() => {
    if (form.customer_id) {
      let isMounted = true;
      axios
        .get(`/api/customers/${form.customer_id}/credit-summary`)
        .then((res) => {
          if (isMounted) setCustomerCreditSummary(res.data);
        })
        .catch(() => {
          if (isMounted) setCustomerCreditSummary(null);
        });
      return () => {
        isMounted = false;
      };
    } else {
      setCustomerCreditSummary(null);
    }
  }, [form.customer_id]);

  const distributionEnrichedRef = useRef(new Set());
  useEffect(() => {
    if (!distributionMode || !form.customer_id) return;
    const cust = (customers || []).find((c) => String(c.id) === String(form.customer_id));
    if (!cust || distributionEnrichedRef.current.has(String(form.customer_id))) return;
    if (cust.drug_licence_no !== undefined || cust.registration_no !== undefined || cust.town_id !== undefined) return;
    distributionEnrichedRef.current.add(String(form.customer_id));
    axios
      .get(`/api/customers/${form.customer_id}`)
      .then(({ data }) => {
        const full = data?.customer || data;
        if (!full?.id) return;
        setCustomers((prev) =>
          prev.map((c) => (String(c.id) === String(full.id) ? { ...c, ...full } : c))
        );
        setForm((prev) =>
          String(prev.customer_id) === String(full.id) &&
          !prev.distribution_town_id && !prev.distribution_salesman_id
            ? { ...prev, ...distributionSnapshotFromCustomer(full) }
            : prev
        );
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [distributionMode, form.customer_id, customers]);

  useEffect(() => {
    if (form.invoice_type === "credit" && form.customer_id && !form.due_date && form.date) {
      const cust = (customers || []).find((c) => String(c.id) === String(form.customer_id));
      const creditDays = Number(cust?.wholesale_credit_days ?? cust?.credit_days ?? 0);
      if (creditDays > 0) {
        const d = new Date(form.date);
        if (!isNaN(d.getTime())) {
          d.setDate(d.getDate() + creditDays);
          const computedDue = d.toISOString().split("T")[0];
          setForm((prev) => ({ ...prev, due_date: computedDue }));
        }
      }
    }
  }, [form.invoice_type, form.customer_id, form.date, customers]);

  const handleHeaderChange = (e) => {
    const { name, value } = e.target;
    const negativeFields = new Set([
      "discount_percentage",
      "discount_amount",
      "tax_percentage",
      "tax_amount",
    ]);
    const allowNegative = negativeFields.has(name);
    const decimalFields = new Set([
      "discount_percentage",
      "discount_amount",
      "tax_percentage",
      "tax_amount",
    ]);
    const v = decimalFields.has(name)
      ? sanitizeNumberInput(value, true, allowNegative)
      : value;
    const tmp = { ...form, [name]: v };
    let next = recalcFooter(tmp, name);
    next[name] = v;
    if (form.invoice_type !== "credit") next.total_receive = String(moneyDueForTotal(next.total));
    if (!receiveTouched && form.invoice_type === "credit") next.total_receive = "";
    setForm(next);
  };

  function handleItemChange(index, field, rawValue) {
    let value = rawValue;
    const allowNegative = field === "item_discount_percentage";
    if (field === "price" || field === "pack_price" || field === "item_discount_percentage") {
      value = sanitizeNumberInput(value, true, allowNegative);
      if (field === "item_discount_percentage" && (value === "-" || value === "-."))
        return setForm((prev) => {
          const items = [...prev.items];
          items[index] = { ...items[index], item_discount_percentage: value };
          return { ...prev, items };
        });
    } else if (field === "pack_quantity" || field === "pack_bonus") {
      value = sanitizeNumberInput(value, true, false);
    } else if (
      field === "unit_quantity" ||
      field === "unit_bonus" ||
      field === "bonus" ||
      field === "pack_size"
    ) {
      value = sanitizeNumberInput(value, false, false);
    }

    setForm((prev) => {
      const items = [...prev.items];
      const existingRow = items[index] || {};
      const productObj =
        productDataCache[existingRow.product_id] ||
        products.find((p) => eqId(p.id, existingRow.product_id)) ||
        existingRow.product ||
        {};
      const ps = Math.max(1, Number(existingRow.pack_size || productObj?.pack_size || 1));
      const avgPrice = Number(productObj?.avg_price || existingRow.avg_price || 0);
      const unitPurchasePrice =
        Number(productObj?.unit_purchase_price || existingRow.unit_purchase_price || 0) ||
        (Number(productObj?.pack_purchase_price || 0) > 0
          ? Number(productObj.pack_purchase_price) / ps
          : 0);

      const currentRow = {
        ...existingRow,
        avg_price: avgPrice > 0 ? avgPrice : existingRow.avg_price,
        unit_purchase_price:
          unitPurchasePrice > 0 ? unitPurchasePrice : existingRow.unit_purchase_price,
        [field]: value,
      };

      if (field === "price" || field === "pack_price") {
        currentRow.is_custom_price = true;
        if (Number(value) > 0) currentRow.missing_wholesale_price = false;
      }

      const row = recalcWholesaleItem(currentRow, field);
      // Manual bonus edit: mark custom in the same update (was a second
      // setForm) so scheme auto-apply never overwrites it.
      if (field === "pack_bonus" || field === "unit_bonus" || field === "bonus") {
        row.is_custom_bonus = true;
      }

      items[index] = row;
      let updated = recalcFooter({ ...prev, items }, "items");
      if (prev.invoice_type !== "credit") updated.total_receive = String(moneyDueForTotal(updated.total));
      if (!receiveTouched && prev.invoice_type === "credit") updated.total_receive = "";
      return updated;
    });
    // Trade scheme auto-apply when product or quantity changes; a manual
    // bonus edit is marked custom so auto-apply does not overwrite it.
    if (field === "product_id" || field === "pack_quantity" || field === "unit_quantity" || field === "quantity") {
      const row = { ...(form.items[index] || {}), [field]: value };
      applySchemeToRow(index, row);
    }
  }

  const addRow = () => {
    setForm((prev) => {
      const next = {
        ...prev,
        items: [...prev.items, createEmptyRow()],
      };
      if (prev.invoice_type !== "credit" || !receiveTouched) {
        const afterFooter = recalcFooter(next, "items");
        if (prev.invoice_type !== "credit") {
          afterFooter.total_receive = String(moneyDueForTotal(afterFooter.total));
        } else {
          afterFooter.total_receive = "";
        }
        return afterFooter;
      }
      return next;
    });
    // New last row must be fully visible (above sticky footer).
    // form.items.length (pre-append) is the new row's index: mount its
    // virtual window, then reveal the real row (never a spacer tr).
    virtualRows.ensureIndex(form.items.length);
    setTimeout(() => {
      const c = itemsScrollRef.current;
      if (!c) return;
      virtualRows.ensureIndex(form.items.length);
      const reveal = (attempt) => {
        const row = c.querySelector(`tbody tr[data-row-index="${form.items.length}"]`);
        if (row) ensureRowVisibleSoon(c, row, { footerSelector: "#wholesale-summary-footer" });
        else if (attempt < 5) requestAnimationFrame(() => reveal(attempt + 1));
      };
      requestAnimationFrame(() => reveal(0));
    }, 60);

  };

  const removeRow = (i) => {
    if (form.items.length <= 1) { resetRow(i); return; }
    const items = form.items.filter((_, idx) => idx !== i);
    let next = recalcFooter({ ...form, items }, "items");
    if (form.invoice_type !== "credit") next.total_receive = String(moneyDueForTotal(next.total));
    if (!receiveTouched && form.invoice_type === "credit") next.total_receive = "";
    setForm(next);
  };

  const resolveId = (val) =>
    typeof val === "object" ? val?.id ?? val?.value ?? val?.product_id : val;

  const resetRow = (rowIndex) => {
    setForm((prev) => {
      const items2 = [...prev.items];
      items2[rowIndex] = createEmptyRow();
      let next = recalcFooter({ ...prev, items: items2 }, "items");
      if (prev.invoice_type !== "credit") next.total_receive = String(moneyDueForTotal(next.total));
      if (!receiveTouched && prev.invoice_type === "credit") next.total_receive = "";
      return next;
    });
  };

  const handleProductSelect = async (rowIndex, productIdOrObj) => {
    const productId = resolveId(productIdOrObj);
    if (!productId && productId !== 0) return;

    const currentRowProductId = form.items[rowIndex]?.product_id;
    const selected =
      products.find((p) => eqId(p.id, productId)) ||
      (typeof productIdOrObj === "object" ? productIdOrObj : {}) ||
      {};

    let isNarcotic = selected?.narcotic === "yes";
    let freshProductData = null;

    // Perf Batch 3 (audit Q8): product + batches in parallel, not
    // serial round-trips per row entry. Both are live fetches; only
    // the waiting is overlapped.
    const batchListPromise = productId ? fetchBatches(productId) : Promise.resolve([]);
    if (productId) {
      try {
        const { data } = await axios.get(`/api/products/${productId}`);
        isNarcotic = data?.narcotic === "yes";
        freshProductData = data;

        setProductDataCache((prev) => ({
          ...prev,
          [productId]: {
            avg_price: Number(data?.avg_price || 0),
            pack_purchase_price: Number(data?.pack_purchase_price || 0),
            unit_purchase_price: Number(data?.unit_purchase_price || 0),
            whole_sale_pack_price: Number(data?.whole_sale_pack_price || 0),
            whole_sale_unit_price: Number(data?.whole_sale_unit_price || 0),
            pack_sale_price: Number(data?.pack_sale_price || 0),
            unit_sale_price: Number(data?.unit_sale_price || 0),
            pack_size: Number(data?.pack_size || 1),
            margin: data?.whole_sale_margin || data?.margin || "",
          },
        }));
      } catch {
        if (selected) {
          setProductDataCache((prev) => ({
            ...prev,
            [productId]: {
              avg_price: Number(selected?.avg_price || 0),
              pack_purchase_price: Number(selected?.pack_purchase_price || 0),
              unit_purchase_price: Number(selected?.unit_purchase_price || 0),
              whole_sale_pack_price: Number(selected?.whole_sale_pack_price || 0),
              whole_sale_unit_price: Number(selected?.whole_sale_unit_price || 0),
              pack_sale_price: Number(selected?.pack_sale_price || 0),
              unit_sale_price: Number(selected?.unit_sale_price || 0),
              pack_size: Number(selected?.pack_size || 1),
              margin: selected?.whole_sale_margin || selected?.margin || "",
            },
          }));
        }
      }
    }

    const packSize = Math.max(1, Number(freshProductData?.pack_size ?? selected?.pack_size ?? 1));
    const baseAvailableUnits = Number(
      freshProductData?.quantity ??
        freshProductData?.available_units ??
        selected?.quantity ??
        selected?.available_units ??
        0
    );

    let currentRowExistingUnits = 0;
    if (saleId && originalInvoiceQuantities[rowIndex]) {
      currentRowExistingUnits = Number(originalInvoiceQuantities[rowIndex].total_units || 0);
    }
    const displayAvailableUnits = baseAvailableUnits + currentRowExistingUnits;

    // Resolve wholesale price: this customer's remembered price first,
    // then the product's catalog wholesale price. NEVER fall back to the
    // retail price — if neither exists the price is left blank for the
    // user to enter, with a warning.
    let packPrice = 0;
    let unitPrice = 0;
    let priceSource = "";
    let rememberedDiscount = null;

    const customerEntry = form.customer_id
      ? customerWholesalePrices[String(productId)]
      : null;
    const remembered = resolveChannelPrice(customerEntry, packSize);

    const catalogWholeSalePack = Number(
      freshProductData?.whole_sale_pack_price ?? selected?.whole_sale_pack_price ?? 0
    );
    const catalogWholeSaleUnit = Number(
      freshProductData?.whole_sale_unit_price ?? selected?.whole_sale_unit_price ?? 0
    );

    if (remembered) {
      packPrice = remembered.pack_price;
      unitPrice = remembered.price;
      priceSource = "customer";
      rememberedDiscount = customerEntry.discount_percentage;
    } else if (catalogWholeSalePack > 0) {
      packPrice = catalogWholeSalePack;
      unitPrice =
        catalogWholeSaleUnit > 0
          ? catalogWholeSaleUnit
          : Number((catalogWholeSalePack / packSize).toFixed(2));
    } else if (catalogWholeSaleUnit > 0) {
      unitPrice = catalogWholeSaleUnit;
      packPrice = Number((catalogWholeSaleUnit * packSize).toFixed(2));
    }

    const batchList = await batchListPromise;
    const assignedBatches = (batchList || []).filter(
      (b) => !b.is_unbatched && b.batch_number && String(b.batch_number).trim() !== ""
    );
    const hasAssignedBatches = assignedBatches.length > 0;
    const hasBatches = Array.isArray(batchList) && batchList.length > 0;

    const usedOnOtherRowsPre = (form.items || [])
      .filter((r, idx) => idx !== rowIndex && eqId(r.product_id, productId))
      .map((r) => (r.batch_number ? String(r.batch_number).trim() : r.is_unbatched ? "__unbatched__" : ""));

    if (!hasBatches && usedOnOtherRowsPre.length > 0) {
      invoiceErrors.showMessage(
        `"${
          freshProductData?.name || selected?.name || "This product"
        }" has no batches and is already added on row ${
          form.items.findIndex((r, idx) => idx !== rowIndex && eqId(r.product_id, productId)) + 1
        }.`
      );
      resetRow(rowIndex);
      focusSoon(() => productRefs.current[rowIndex]?.querySelector?.("input"));
      return;
    }

    const availableBatchesPre = (batchList || []).filter((b) => {
      const key = b.is_unbatched ? "__unbatched__" : String(b.batch_number).trim();
      return !usedOnOtherRowsPre.includes(key);
    });

    if (hasBatches && availableBatchesPre.length === 0 && usedOnOtherRowsPre.length > 0) {
      invoiceErrors.showMessage(
        `All batches and unassigned stock for "${
          freshProductData?.name || selected?.name || "this product"
        }" are already allocated on earlier rows.`
      );
      resetRow(rowIndex);
      focusSoon(() => productRefs.current[rowIndex]?.querySelector?.("input"));
      return;
    }

    const existingBatchNumber = eqId(currentRowProductId, productId)
      ? form.items[rowIndex]?.batch_number
      : "";
    const existingExpiry = eqId(currentRowProductId, productId)
      ? form.items[rowIndex]?.expiry
      : "";
    const existingIsUnbatched = eqId(currentRowProductId, productId)
      ? Boolean(form.items[rowIndex]?.is_unbatched)
      : false;

    if (freshProductData || (selected && selected.id)) {
      upsertProducts([freshProductData || selected]);
    }

    // SQ6-BUG-04: defaultPackQty/defaultUnitQty were declared INSIDE the
    // setForm updater below but referenced AFTER it (applySchemeToRow),
    // throwing ReferenceError on every wholesale product pick and skipping
    // trade-scheme auto-apply. Compute them here, in function scope, from
    // the same inputs the updater uses (same-product row values, else the
    // FEFO batch availability over the same pre-filtered batch list), and
    // reuse them inside the updater so the row quantities and the scheme
    // auto-apply can never disagree.
    const pickedFefoBatch = hasBatches
      ? availableBatchesPre.find((b) => !b.is_unbatched && !b.is_expired && b.available_units > 0) ||
        availableBatchesPre.find((b) => !b.is_unbatched && b.available_units > 0) ||
        availableBatchesPre.find((b) => b.is_unbatched && b.available_units > 0) ||
        availableBatchesPre[0] ||
        batchList[0]
      : null;
    const pickedBatchAvailableUnits = Number(pickedFefoBatch?.available_units ?? displayAvailableUnits);
    const isSameProductPick = eqId(currentRowProductId, productId);
    const defaultPackQty = isSameProductPick
      ? form.items[rowIndex]?.pack_quantity
      : packSize > 1 && pickedBatchAvailableUnits >= packSize
      ? "1"
      : "";
    const defaultUnitQty = isSameProductPick
      ? form.items[rowIndex]?.unit_quantity
      : packSize <= 1 || pickedBatchAvailableUnits < packSize
      ? "1"
      : "";

    setForm((prev) => {
      const items = [...prev.items];
      const isSameProd = eqId(currentRowProductId, productId);
      const shouldPreserveBatch = isSameProd && (existingBatchNumber || existingIsUnbatched);

      const usedOnOtherRows = items
        .filter((r, idx) => idx !== rowIndex && eqId(r.product_id, productId))
        .map((r) => (r.batch_number ? String(r.batch_number).trim() : r.is_unbatched ? "__unbatched__" : ""));

      const availableBatches = (batchList || []).filter((b) => {
        const key = b.is_unbatched ? "__unbatched__" : String(b.batch_number).trim();
        return !usedOnOtherRows.includes(key);
      });

      const fefoBatch = hasBatches
        ? availableBatches.find((b) => !b.is_unbatched && !b.is_expired && b.available_units > 0) ||
          availableBatches.find((b) => !b.is_unbatched && b.available_units > 0) ||
          availableBatches.find((b) => b.is_unbatched && b.available_units > 0) ||
          availableBatches[0] ||
          batchList[0]
        : null;

      const allocatedBatchNumber = shouldPreserveBatch
        ? existingBatchNumber
        : !hasAssignedBatches
        ? ""
        : fefoBatch && !fefoBatch.is_unbatched
        ? fefoBatch.batch_number
        : "";
      const allocatedExpiry = shouldPreserveBatch
        ? existingExpiry
        : !hasAssignedBatches
        ? ""
        : fefoBatch && !fefoBatch.is_unbatched
        ? fefoBatch.expiry || fefoBatch.expiry_date || ""
        : "";
      const allocatedIsUnbatched = shouldPreserveBatch
        ? existingIsUnbatched
        : !hasAssignedBatches
        ? true
        : Boolean(fefoBatch?.is_unbatched);

      const batchAvailableUnits = Number(fefoBatch?.available_units ?? displayAvailableUnits);
      const fefoPackPrice =
        priceSource !== "customer" && !allocatedIsUnbatched && fefoBatch && Number(fefoBatch.whole_sale_pack_price) > 0
          ? Number(fefoBatch.whole_sale_pack_price)
          : 0;
      const fefoUnitPrice =
        priceSource !== "customer" && !allocatedIsUnbatched && fefoBatch && Number(fefoBatch.whole_sale_unit_price) > 0
          ? Number(fefoBatch.whole_sale_unit_price)
          : 0;

      let effectivePackPrice = packPrice;
      let effectiveUnitPrice = unitPrice;
      if (fefoPackPrice > 0 && fefoUnitPrice > 0) {
        effectivePackPrice = fefoPackPrice;
        effectiveUnitPrice = fefoUnitPrice;
      } else if (fefoPackPrice > 0) {
        effectivePackPrice = fefoPackPrice;
        effectiveUnitPrice = Number((fefoPackPrice / packSize).toFixed(2));
      } else if (fefoUnitPrice > 0) {
        effectiveUnitPrice = fefoUnitPrice;
        effectivePackPrice = Number((fefoUnitPrice * packSize).toFixed(2));
      }

      // Default to 1 Pack if at least 1 pack is in stock and packSize > 1, otherwise 1 Unit
      // (SQ6-BUG-04: defaultPackQty/defaultUnitQty are hoisted above
      // setForm so applySchemeToRow below can use them too.)

      const resolvedAvgPrice = Number(freshProductData?.avg_price ?? selected?.avg_price ?? 0);
      const resolvedUnitPurchase =
        Number(freshProductData?.unit_purchase_price ?? selected?.unit_purchase_price ?? 0) ||
        (Number(freshProductData?.pack_purchase_price ?? selected?.pack_purchase_price ?? 0) > 0
          ? Number(freshProductData?.pack_purchase_price ?? selected?.pack_purchase_price) / packSize
          : 0);

      items[rowIndex] = recalcWholesaleItem(
        {
          ...items[rowIndex],
          product_id: productId,
          product_name:
            freshProductData?.name ?? selected?.name ?? items[rowIndex]?.product_name ?? "",
          product: freshProductData ?? (selected?.id ? selected : null),
          pack_size: packSize,
          pack_price: effectivePackPrice,
          price: effectiveUnitPrice,
          avg_price: resolvedAvgPrice > 0 ? resolvedAvgPrice : "",
          unit_purchase_price: resolvedUnitPurchase > 0 ? resolvedUnitPurchase : "",
          batch_number: allocatedBatchNumber,
          is_unbatched: allocatedIsUnbatched,
          expiry: allocatedExpiry,
          current_quantity: String(batchAvailableUnits),
          pack_quantity: defaultPackQty,
          unit_quantity: defaultUnitQty,
          pack_bonus: isSameProd ? items[rowIndex]?.pack_bonus ?? "" : "",
          unit_bonus: isSameProd ? items[rowIndex]?.unit_bonus ?? "" : "",
          bonus: isSameProd ? items[rowIndex]?.bonus ?? "" : "",
          item_discount_percentage:
            rememberedDiscount != null
              ? rememberedDiscount
              : items[rowIndex]?.item_discount_percentage ?? "",
          is_narcotic: isNarcotic,
          is_custom_price: false,
          price_source: priceSource,
          missing_wholesale_price: !(effectivePackPrice > 0) && !(effectiveUnitPrice > 0),
        },
        defaultPackQty ? "pack_quantity" : "unit_quantity"
      );

      let next = recalcFooter({ ...prev, items }, "items");
      if (prev.invoice_type !== "credit") next.total_receive = String(moneyDueForTotal(next.total));
      if (!receiveTouched && prev.invoice_type === "credit") next.total_receive = "";
      return next;
    });

    const batchHasWholesalePrice =
      pickedFefoBatch &&
      !pickedFefoBatch.is_unbatched &&
      (Number(pickedFefoBatch.whole_sale_pack_price) > 0 ||
        Number(pickedFefoBatch.whole_sale_unit_price) > 0);
    if (!(packPrice > 0) && !(unitPrice > 0) && !batchHasWholesalePrice) {
      toast(
        `No wholesale price set for "${freshProductData?.name || selected?.name || "this product"}" — enter the wholesale price manually. The retail price is not used.`,
        { icon: "⚠️", duration: 7000, id: `missing-wholesale-${productId}` }
      );
    }

    focusSoon(
      () =>
        hasAssignedBatches
          ? batchRefs.current[rowIndex]?.querySelector?.("input")
          : packSize > 1
            ? packQtyRefs.current[rowIndex]
            : unitQtyRefs.current[rowIndex],
      { select: !hasAssignedBatches }
    );

    // Trade scheme auto-apply on product pick (default quantities set above).
    applySchemeToRow(rowIndex, {
      product_id: productId,
      pack_quantity: defaultPackQty ?? "",
      unit_quantity: defaultUnitQty ?? "",
      is_custom_bonus: false,
    });
  };

  const handleBatchSelect = async (rowIndex, batchNum, batchObj = null) => {
    const row0 = form.items[rowIndex];
    if (!row0?.product_id) return;

    // Perf Batch 3 (audit Q8): reuse the batch list only when it was
    // fetched live moments ago (product select just fetched it). An
    // older list always refetches live below — Avail stays exact.
    const cachedBatchList = batchesByProductRef.current[String(row0.product_id)];
    const reuseJustFetched =
      Array.isArray(cachedBatchList) &&
      isBatchListFresh(batchesFetchedAtRef.current[String(row0.product_id)]);
    const loadBatchesForSelect = async () =>
      reuseJustFetched ? cachedBatchList : fetchBatches(row0.product_id);

    if (
      batchObj?.is_unbatched ||
      batchNum === "" ||
      batchNum === "__unbatched__" ||
      batchNum === "[Unbatched Stock]" ||
      batchNum === "[Unassigned Stock]"
    ) {
      const batches = await loadBatchesForSelect();
      const unbatchedItem = reuseJustFetched
        ? batchObj || (batches || []).find((x) => x.is_unbatched)
        : (batches || []).find((x) => x.is_unbatched) || batchObj;
      let unbatchedAvailable = unbatchedItem?.available_units;
      if (unbatchedAvailable == null) {
        try {
          const res = await axios.get(
            `/api/products/available-quantity?product_id=${row0.product_id}&batch=`
          );
          unbatchedAvailable = Number(res?.data?.unbatched_units ?? res?.data?.available_units ?? 0);
        } catch {
          unbatchedAvailable = 0;
        }
      }
      handleBatchSelectWithCalculatedAvailable(rowIndex, "", unbatchedAvailable, "", true, unbatchedItem);
      return;
    }

    try {
      const batches = await loadBatchesForSelect();
      const b = reuseJustFetched
        ? batchObj || (batches || []).find((x) => String(x.batch_number) === String(batchNum))
        : (batches || []).find((x) => String(x.batch_number) === String(batchNum)) || batchObj;

      const batchExpiry = b?.expiry || b?.expiry_date || "";

      if (b?.is_expired) {
        toast.error(
          `Warning: Batch ${batchNum} is EXPIRED (${batchExpiry}). Supervisor override required.`,
          { id: "expired-batch-warn-ws" }
        );
      }

      if (b?.available_units != null && Number.isFinite(Number(b.available_units))) {
        handleBatchSelectWithCalculatedAvailable(
          rowIndex,
          batchNum,
          Number(b.available_units),
          batchExpiry,
          false,
          b
        );
        return;
      }

      const baseAvailable = Number(b?.available_units ?? 0);
      const params = new URLSearchParams({
        product_id: row0.product_id || "",
        batch: batchNum || "",
      }).toString();

      try {
        const res = await axios.get(`/api/products/available-quantity?${params}`);
        const apiAvailable = Number(
          res?.data?.available_units ?? res?.data?.available ?? res?.data?.quantity ?? 0
        );
        if (Number.isFinite(apiAvailable)) {
          handleBatchSelectWithCalculatedAvailable(rowIndex, batchNum, apiAvailable, batchExpiry, false, b);
          return;
        }
      } catch {}

      handleBatchSelectWithCalculatedAvailable(rowIndex, batchNum, baseAvailable, batchExpiry, false, b);
    } catch {}
  };

  const handleBatchSelectWithCalculatedAvailable = (
    rowIndex,
    batchNum,
    baseAvailable,
    batchExpiry = "",
    isUnbatched = false,
    batchPricingObj = null
  ) => {
    const available = Number(baseAvailable || 0);
    const exp = isUnbatched ? "" : batchExpiry || asISODate(form.items[rowIndex]?.expiry || "");
    const packSize = Math.max(1, Number(form.items[rowIndex]?.pack_size || 1));

    setForm((prev) => {
      const items = [...prev.items];
      const currentRow = items[rowIndex] || {};
      const batchPackPrice =
        batchPricingObj && Number(batchPricingObj.whole_sale_pack_price) > 0
          ? Number(batchPricingObj.whole_sale_pack_price)
          : 0;
      const batchUnitPrice =
        batchPricingObj && Number(batchPricingObj.whole_sale_unit_price) > 0
          ? Number(batchPricingObj.whole_sale_unit_price)
          : 0;

      let nextPackPrice = currentRow.pack_price;
      let nextUnitPrice = currentRow.price;
      if (!currentRow.is_custom_price && currentRow.price_source !== "customer") {
        if (batchPackPrice > 0 && batchUnitPrice > 0) {
          nextPackPrice = batchPackPrice;
          nextUnitPrice = batchUnitPrice;
        } else if (batchPackPrice > 0) {
          nextPackPrice = batchPackPrice;
          nextUnitPrice = Number((batchPackPrice / packSize).toFixed(2));
        } else if (batchUnitPrice > 0) {
          nextUnitPrice = batchUnitPrice;
          nextPackPrice = Number((batchUnitPrice * packSize).toFixed(2));
        }
      }

      const updated = {
        ...currentRow,
        pack_price: nextPackPrice,
        price: nextUnitPrice,
        missing_wholesale_price:
          Number(nextPackPrice) > 0 || Number(nextUnitPrice) > 0
            ? false
            : currentRow.missing_wholesale_price,
        batch_number: batchNum,
        is_unbatched: isUnbatched,
        expiry: exp,
        current_quantity: String(available),
      };
      items[rowIndex] = recalcWholesaleItem(updated, "batch_select");
      let next = recalcFooter({ ...prev, items }, "items");
      if (prev.invoice_type !== "credit") next.total_receive = String(moneyDueForTotal(next.total));
      if (!receiveTouched && prev.invoice_type === "credit") next.total_receive = "";
      return next;
    });
    focusSoon(
      () => (packSize > 1 ? packQtyRefs.current[rowIndex] : unitQtyRefs.current[rowIndex]),
      { select: true }
    );
  };

  const upsertProducts = (list) => {
    if (!Array.isArray(list) || !list.length) return;
    setProducts((prev) =>
      mergeProducts(prev, list, { keepIds: formItemsRef.current.map((it) => it?.product_id) })
    );
    setProductDataCache((prev) => {
      const next = { ...prev };
      list.forEach((p) => {
        if (!p || p.id == null) return;
        next[p.id] = {
          avg_price: Number(p?.avg_price || 0),
          pack_purchase_price: Number(p?.pack_purchase_price || 0),
          unit_purchase_price: Number(p?.unit_purchase_price || 0),
          whole_sale_pack_price: Number(p?.whole_sale_pack_price || 0),
          whole_sale_unit_price: Number(p?.whole_sale_unit_price || 0),
          pack_sale_price: Number(p?.pack_sale_price || 0),
          unit_sale_price: Number(p?.unit_sale_price || 0),
          pack_size: Number(p?.pack_size || 1),
          margin: p?.whole_sale_margin || p?.margin || "",
        };
      });
      return next;
    });
  };

  const ensureProductsForItems = async (items = []) => {
    const ids = Array.from(new Set(items.map((it) => it.product_id).filter(Boolean))).map(String);
    if (!ids.length) return;
    const have = new Set((products || []).map((p) => String(p.id)));
    const missing = ids.filter((id) => !have.has(id));
    if (!missing.length) return;

    if (byIdsSupportedRef.current) {
      try {
        const { data } = await axios.get("/api/products/by-ids", {
          params: { ids: missing.join(",") },
        });
        const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
        upsertProducts(list);
        return;
      } catch (err) {
        if (err?.response?.status === 404) {
          byIdsSupportedRef.current = false;
        }
      }
    }

    const fetched = await Promise.all(
      missing.map(async (id) => {
        try {
          const { data } = await axios.get(`/api/products/${id}`);
          return data;
        } catch {
          try {
            const { data } = await axios.get("/api/products/search", { params: { q: id, limit: 1 } });
            return Array.isArray(data?.data) ? data.data[0] : Array.isArray(data) ? data[0] : null;
          } catch {
            return null;
          }
        }
      })
    );
    upsertProducts(fetched.filter(Boolean));
  };

  const ensureBatchesForItems = async (items = []) => {
    const productIds = Array.from(new Set(items.map((it) => it.product_id).filter(Boolean)));
    const batchMap = {};
    // Parallel (Batch 3): loading an edit/draft bill must not wait
    // one round-trip per product in series.
    await Promise.all(
      productIds.map(async (pid) => {
        try {
          batchMap[String(pid)] = await fetchBatches(pid);
        } catch {}
      })
    );
    return batchMap;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    invoiceErrors.clear();

    const effectiveCustomerId = form.customer_id;
    const effectiveCustomer = findCustomer(effectiveCustomerId);
    if (!effectiveCustomerId || (effectiveCustomer && isWalkInOrDefaultCustomer(effectiveCustomer))) {
      return showCustomerRequired();
    }
    setCustomerError(false);

    const hasNarcoticProduct = form.items.some((item) => item.is_narcotic === true);
    if (isPharmacy && rxEnforcementMode === "off" && hasNarcoticProduct) { // Off = old behaviour; warn/enforce handled server-side
      if (!form.doctor_name || form.doctor_name.trim() === "") {
        return invoiceErrors.showMessage("Doctor name is required for narcotic products");
      }
      if (!form.patient_name || form.patient_name.trim() === "") {
        return invoiceErrors.showMessage("Patient name is required for narcotic products");
      }
    }

    const belowCostWarnings = [];
    for (let i = 0; i < form.items.length; i++) {
      const it = form.items[i];
      if (!it.product_id) return invoiceErrors.showMessage(`Row ${i + 1}: select a product`, i);
      const list = batchesByProduct[String(it.product_id)];
      const hasBatches = Array.isArray(list) && list.some((b) => !b.is_unbatched && b.batch_number);
      if (hasBatches && !it.batch_number && !it.is_unbatched)
        return invoiceErrors.showMessage(`Row ${i + 1}: select a batch or unbatched stock`, i);

      const billedUnits = Number(it.quantity || 0);
      const bonusUnits = Number(it.bonus || 0);
      const totalStockNeeded = billedUnits + bonusUnits;

      if (billedUnits <= 0) {
        return invoiceErrors.showMessage(`Row ${i + 1}: enter Pack Qty or Unit Qty`, i);
      }
      const available = Number(it.current_quantity || 0);
      if (totalStockNeeded > available) {
        // current_quantity is the selected batch's availability: name
        // the batch so qty 100 vs batch 64 is plain before saving.
        return invoiceErrors.showMessage(
          it.batch_number
            ? `Row ${i + 1}: total units (${billedUnits}${bonusUnits > 0 ? ` + ${bonusUnits} bonus` : ""}) exceeds batch ${it.batch_number} stock — only ${available} units in this batch. Reduce qty or pick another batch.`
            : `Row ${i + 1}: total units (${billedUnits}${bonusUnits > 0 ? ` + ${bonusUnits} bonus` : ""}) exceeds available stock (${available} units)`,
          i
        );
      }

      // Below cost: warn, never block (item/bill discount and bonus
      // units count; equal to cost is fine). Operator decides.
      const unitCost = getRowUnitCost(it);
      if (unitCost > 0) {
        const packSize = Math.max(1, Number(it.pack_size || 1));
        const lineNet0 = Number(it.sub_total ?? billedUnits * Number(it.price || 0) * (1 - Number(it.item_discount_percentage || 0) / 100));
        const netBase = form.items.reduce((sum, r) => sum + Number(r.sub_total || 0), 0);
        const billDiscAmt = Number(form.discount_amount || 0) > 0
          ? Number(form.discount_amount)
          : (netBase * Number(form.discount_percentage || 0)) / 100;
        const billShare = netBase > 0 ? billDiscAmt * (lineNet0 / netBase) : 0;
        const lineNet = Math.round((lineNet0 - billShare) * 100) / 100;
        const lineCost = Math.round((billedUnits + bonusUnits) * unitCost * 100) / 100;
        if (lineNet < lineCost - 0.01) {
          setInvalidPriceRows((p) => ({ ...p, [i]: true }));
          const effUnit = billedUnits > 0 ? lineNet / billedUnits : 0;
          belowCostWarnings.push(
            `Row ${i + 1}: "${it.product_name || `Product #${it.product_id}`}" effective Rs. ${effUnit.toFixed(2)}/unit is below cost Rs. ${unitCost.toFixed(2)}/unit (Rs. ${(unitCost * packSize).toFixed(2)}/pack).`
          );
        }
      }
    }

    if (belowCostWarnings.length
      && !window.confirm(`Warning — selling below cost:\n${belowCostWarnings.join("\n")}\n\nSave anyway?`)) return;

    // Unique product batch & unassigned validation
    {
      const seenProductBatches = new Set();
      for (let i = 0; i < form.items.length; i++) {
        const it = form.items[i];
        if (!it.product_id) continue;
        const pId = String(it.product_id);
        const pName = it.product_name || `Product #${pId}`;
        const batchKey = it.batch_number ? `batch:${it.batch_number.trim()}` : "unbatched";
        const uniqueKey = `${pId}::${batchKey}`;

        if (seenProductBatches.has(uniqueKey)) {
          if (batchKey === "unbatched") {
            return invoiceErrors.showMessage(
              `Row ${i + 1}: Unassigned stock for "${pName}" can only be added once per invoice.`,
              i
            );
          } else {
            return invoiceErrors.showMessage(
              `Row ${i + 1}: Duplicate batch "${it.batch_number}" for "${pName}". Each batch can only be selected once.`,
              i
            );
          }
        }
        seenProductBatches.add(uniqueKey);
      }
    }

    // Missing wholesale price: product has no catalog wholesale price and
    // no remembered customer price, and the user left the price blank.
    // Warn and confirm — never silently substitute the retail price.
    {
      const missingRows = form.items
        .map((it, i) => ({ it, i }))
        .filter(({ it }) => {
          if (!it.product_id || Number(it.price || 0) > 0 || Number(it.pack_price || 0) > 0) return false;
          if (customerWholesalePrices[String(it.product_id)]) return false;
          const prod =
            productDataCache[it.product_id] ||
            products.find((pr) => eqId(pr.id, it.product_id)) ||
            it.product;
          return it.missing_wholesale_price || !hasWholesaleCatalogPrice(prod);
        });
      if (missingRows.length > 0) {
        const names = missingRows
          .map(({ it, i }) => `Row ${i + 1}: ${it.product_name || `Product #${it.product_id}`}`)
          .join("\n");
        toast(
          `No wholesale price for:\n${names}\nEnter a wholesale price, or confirm to save with the price left blank.`,
          { icon: "⚠️", duration: 8000 }
        );
        if (
          !window.confirm(
            `No wholesale price set for:\n${names}\n\nThe retail price will NOT be used. Save with the wholesale price left blank (0)?\n\nCancel to go back and enter a wholesale price.`
          )
        ) {
          return invoiceErrors.showMessage(
            `Row ${missingRows[0].i + 1}: enter a wholesale price before saving.`,
            missingRows[0].i
          );
        }
      }
    }

    // total_receive & Walk-In Customer unpaid credit (Udhar) validation
    const totalNum = Math.round(Number(form.total || 0));
    const submitCustomerForLoyalty = (customersRef.current || customers || []).find(
      (c) => String(c.id) === String(effectiveCustomerId)
    );
    const submitSplit = insuranceSelection.policy_id
      ? insuranceSplit(totalNum, insuranceSelection.policy)
      : { patient_amount: totalNum, insurer_amount: 0 };
    const loyaltySubmitPoints =
      saleId || isWalkInCustomerName(submitCustomerForLoyalty?.name)
        ? 0
        : effectiveLoyaltyRedeemPoints(loyaltyRedeemPoints, {
            billTotal: submitSplit.patient_amount,
            settings: loyaltySettings,
          });
    const loyaltySubmitAmount = Math.min(
      submitSplit.patient_amount,
      loyaltyRedeemValue(loyaltySubmitPoints, loyaltySettings)
    );
    // Money received excludes loyalty value and the insurer share.
    const recvNum =
      form.invoice_type !== "credit"
        ? Math.max(0, submitSplit.patient_amount - loyaltySubmitAmount)
        : Math.round(Number(form.total_receive || 0));
    {
      if (recvNum < 0) return invoiceErrors.showMessage("Total Receive cannot be negative");
      if (form.invoice_type !== "credit" && recvNum > totalNum) {
        return invoiceErrors.showMessage("Total Receive cannot exceed Total");
      }

      // Named-customer rule already enforced above (cash and credit alike).
    }

    const payload = {
      ...form,
      customer_id: effectiveCustomerId,
      sale_type: "wholesale",
      wholesale_type: "pack",
      invoice_type: form.invoice_type ?? "debit",
      payment_method: effectivePaymentMethod({
        invoiceType: form.invoice_type, totalReceive: recvNum, method: form.payment_method,
      }),
      account_id: effectivePaymentMethod({
        invoiceType: form.invoice_type, totalReceive: recvNum, method: form.payment_method,
      }) === "credit" ? null : form.account_id,
      total_receive: form.invoice_type !== "credit" ? String(recvNum) : form.total_receive,
      loyalty_redeem_points: loyaltySubmitPoints > 0 ? loyaltySubmitPoints : undefined,
      insurance_policy_id: insuranceSelection.policy_id || null,
      insurance_pre_auth_no: insuranceSelection.policy_id
        ? (insuranceSelection.pre_auth_no || null) : null,
      insurance_claim_no: insuranceSelection.policy_id
        ? (insuranceSelection.claim_no || null) : null,
      advance_tax_mode: advanceTaxSettings?.enabled || Number(form.advance_tax_amount || 0) > 0
        ? advanceMode : undefined,
      advance_tax_cpr_no: form.advance_tax_cpr_no || undefined,
      due_date: form.due_date || undefined,
      discount_percentage:
        form.discount_percentage === "-" || form.discount_percentage === "-."
          ? "-0"
          : form.discount_percentage,
      items: form.items.map((it) => {
        const packSize = Math.max(1, Number(it.pack_size || 1));
        const totalUnits = Math.max(
          0,
          Math.floor(
            Number(
              it.unit_quantity ||
                it.quantity ||
                Math.round(Number(it.pack_quantity || 0) * packSize) ||
                0
            )
          )
        );
        const packQty = Number((totalUnits / packSize).toFixed(2));
        const unitQty = totalUnits;
        const bonusUnits = Math.max(
          0,
          Math.floor(
            Number(
              it.unit_bonus ||
                it.bonus ||
                Math.round(Number(it.pack_bonus || 0) * packSize) ||
                0
            )
          )
        );
        const packBonus = Number((bonusUnits / packSize).toFixed(2));
        const unitBonus = bonusUnits;
        const unitPrice = Number(it.price || 0);
        const packPrice =
          Number(it.pack_price || 0) > 0
            ? Number(it.pack_price)
            : Number((unitPrice * packSize).toFixed(2));

        const isNewItem = String(it.id).startsWith("row_") || !it.id;
        const { id, price_source, missing_wholesale_price, ...itemWithoutId } = it;
        return {
          ...itemWithoutId,
          ...(isNewItem ? {} : { id: parseInt(it.id, 10) }),
          sale_type: "wholesale",
          pack_size: packSize,
          pack_quantity: packQty,
          unit_quantity: unitQty,
          quantity: totalUnits,
          pack_bonus: packBonus,
          unit_bonus: unitBonus,
          bonus: bonusUnits,
          pack_price: packPrice,
          price: unitPrice,
          item_discount_percentage:
            it.item_discount_percentage === "-" || it.item_discount_percentage === "-."
              ? "-0"
              : it.item_discount_percentage || 0,
        };
      }),
    };
    delete payload.cash_given;
    if (distributionMode) {
      for (const field of ["distribution_town_id", "distribution_area_id", "distribution_salesman_id", "distribution_med_rep_id", "distribution_doctor_id"]) {
        const v = form[field];
        payload[field] = v === "" || v === null || v === undefined ? null : Number(v);
      }
    } else {
      delete payload.distribution_town_id;
      delete payload.distribution_area_id;
      delete payload.distribution_salesman_id;
      delete payload.distribution_med_rep_id;
      delete payload.distribution_doctor_id;
    }
    if (!saleId && prescriptionIdsRef.current.length) {
      payload.prescription_upload_ids = [...prescriptionIdsRef.current];
    }

    const executeSave = async (dataPayload, updateDrawer = null) => {
      try {
        if (saleId) {
          if (updateDrawer !== null) {
            dataPayload.update_drawer = updateDrawer;
          }
          const res = await axios.put(`/api/sale-invoices/${saleId}`, dataPayload);
          const id = res?.data?.id ?? saleId;
          window.dispatchEvent(new CustomEvent("cash-drawer-changed"));
          window.dispatchEvent(new CustomEvent("accounts-changed"));
          try {
            localStorage.setItem("cash_drawer_sync", String(Date.now()));
          } catch {}
          try {
            localStorage.setItem("accounts_sync", String(Date.now()));
          } catch {}
          toast.success(distributionMode ? "Distribution invoice updated" : "Wholesale invoice updated");
          showChannelPriceToasts(res?.data);
            showSchemeToasts(res?.data);
          showSchemeToasts(res?.data);
          if (res?.data?.rx_warning) toast(res.data.rx_warning.message, { icon: "⚠️", duration: 6000 });
          if (res?.data?.clinical_warning) toast(clinicalWarningText(res.data), { icon: "⚠️", duration: 9000 });
          guard.allowLeave(); if (onSuccess) onSuccess(res.data, id);
          else navigate(`/wholesale-invoices/${id}`);
        } else {
          if (draftHook.activeDraftId) {
            dataPayload.draft_id = draftHook.activeDraftId;
          }
          dataPayload.idempotency_key = getSaleIdemKey();
          const res = await axios.post("/api/sale-invoices", dataPayload);
          const id = res?.data?.id;
          if (id && orderRequestIdRef.current) {
            await axios
              .post(`/api/booker/desk/order-requests/${orderRequestIdRef.current}/link-invoice`, {
                sale_invoice_id: id,
              })
              .catch(() => {});
            orderRequestIdRef.current = null;
          }
          window.dispatchEvent(new CustomEvent("cash-drawer-changed"));
          window.dispatchEvent(new CustomEvent("accounts-changed"));
          try {
            localStorage.setItem("cash_drawer_sync", String(Date.now()));
          } catch {}
          try {
            localStorage.setItem("accounts_sync", String(Date.now()));
          } catch {}
          draftHook.resetToNew();
          // SQ4-BUG-01: a concurrent identical submit is deduped server-side
          // (already_posted, or the draft re-post "already created") — say so
          // plainly instead of a success toast. Hand the existing invoice to
          // onSuccess / navigation, as on a normal create.
          const isDuplicate =
            res?.data?.already_posted === true || /already created/i.test(String(res?.data?.message || ""));
          if (isDuplicate) {
            toast.error(
              `This identical sale was already created as ${res?.data?.posted_number || `#${id}`} — no new sale was created.`,
              { duration: 6000 }
            );
          } else {
            toast.success(distributionMode ? "Distribution invoice created" : "Wholesale invoice created");
            showChannelPriceToasts(res?.data);
            if (res?.data?.loyalty && (res.data.loyalty.earned > 0 || res.data.loyalty.redeemed > 0)) {
              toast.success(
                `Loyalty: earned ${res.data.loyalty.earned ?? 0} pts` +
                  (res.data.loyalty.redeemed > 0
                    ? `, redeemed ${res.data.loyalty.redeemed} pts (Rs. ${Number(res.data.loyalty.redeem_amount || 0).toFixed(2)})`
                    : "") +
                  ` · balance ${res.data.loyalty.balance ?? 0} pts`
              );
            }
            if (res?.data?.rx_warning) toast(res.data.rx_warning.message, { icon: "⚠️", duration: 6000 });
          if (res?.data?.clinical_warning) toast(clinicalWarningText(res.data), { icon: "⚠️", duration: 9000 });
          }
          // Invoice exists now (created or deduped) — the next invoice gets
          // a fresh idempotency key (SQ4-BUG-01). No id = not saved; keep
          // the key so a retry dedups instead of double-posting.
          // Staged prescriptions: create tx already attached them; this
          // idempotent call covers the dedup-replay path.
          if (id && prescriptionIdsRef.current.length) {
            await axios.post(`/api/sale-invoices/${id}/prescriptions/attach`, {
              prescription_upload_ids: [...prescriptionIdsRef.current],
            }).catch(() => {});
            prescriptionIdsRef.current = [];
          }
          if (id) saleIdemKeyRef.current = null;
          guard.allowLeave(); if (onSuccess) onSuccess(res.data, id);
          else if (id) navigate(`/wholesale-invoices/${id}`);
          else invoiceErrors.showMessage("Missing invoice ID from server response.");
        }
      } catch (err) {
        if (distributionMode && isLicenceEnforceBlock(err)) {
          // Licence/NTN Enforce: manager PIN retries the same payload;
          // nothing was saved yet.
          setLicencePinPrompt({
            isOpen: true,
            message: err.response.data.message,
            execute: (pinFields = {}) =>
              executeSave({ ...dataPayload, ...(pinFields || {}) }, updateDrawer),
          });
          return;
        }
        if (isClinicalOverrideBlock(err)) {
          // Gap #6: clinical checks (enforce) blocked the sale — manager
          // override retries the same payload; nothing was sold yet.
          setClinicalPrompt({
            isOpen: true,
            data: err.response.data,
            execute: (clinicalFields = {}) =>
              executeSave({ ...dataPayload, ...(clinicalFields || {}) }, updateDrawer),
          });
          return;
        }
        if (err?.response?.status === 422 && err?.response?.data?.requires_rx_override) {
          setRxPrompt({
            isOpen: true,
            data: err.response.data,
            execute: (rxFields = {}) => executeSave({ ...dataPayload, ...(rxFields || {}) }, updateDrawer),
          });
          return;
        }
        if (err?.response?.status === 422 && err?.response?.data?.requires_override) {
          setCreditOverridePrompt({
            isOpen: true,
            message: err.response.data.message,
            excessAmount: err.response.data.excess_amount,
            creditLimit: err.response.data.credit_limit,
            currentBalance: err.response.data.current_balance,
            projectedBalance: err.response.data.projected_balance,
            isHold: err.response.data.credit_status === "on_hold",
            execute: (overrideCreds = {}) =>
              executeSave(
                { ...dataPayload, ...(overrideCreds || {}), credit_override: true },
                updateDrawer
              ),
          });
          return;
        }
        if (err?.response?.status === 422 && err?.response?.data?.requires_discount_override) {
          setDiscountOverridePrompt({
            isOpen: true,
            message: err.response.data.message,
            productName: err.response.data.product_name,
            maxDiscount: err.response.data.max_discount,
            requestedDiscount: err.response.data.requested_discount,
            execute: (overrideCreds = {}) =>
              executeSave(
                { ...dataPayload, ...(overrideCreds || {}), discount_override: true },
                updateDrawer
              ),
          });
          return;
        }
        if (err?.response?.status === 422 && err?.response?.data?.requires_expired_override) {
          setExpiredOverridePrompt({
            isOpen: true,
            data: err.response.data,
            execute: (overrideCreds = {}) =>
              executeSave(
                { ...dataPayload, ...(overrideCreds || {}), expired_override: true },
                updateDrawer
              ),
          });
          return;
        }
        invoiceErrors.showError(err);
      }
    };

    // Drawer closed: warn, never block (fail-open).
    if (shouldWarnDrawerClosed({ isOpen: false, method: payload.payment_method, amount: recvNum })) {
      try {
        const drawerRes = await axios.get("/api/cash-drawer/current", { params: { summary_only: 1 } });
        if (shouldWarnDrawerClosed({
          isOpen: !!drawerRes.data?.is_open, method: payload.payment_method, amount: recvNum,
        }) && !window.confirm(DRAWER_CLOSED_WARNING)) return;
      } catch { /* never stop a sale */ }
    }

    if (saleId) {
      const orig = originalInvoiceMetaRef.current || {};
      const oldPayMethod = orig.payment_method || "cash";
      const oldInvType = orig.invoice_type || "debit";
      let oldReceived = Number(orig.total_receive ?? 0);
      if (oldInvType === "debit" && oldReceived <= 0) {
        oldReceived = Number(orig.total ?? 0);
      }
      const oldCash = oldPayMethod === "cash" ? oldReceived : 0;

      const newPayMethod = payload.payment_method || "cash";
      const newInvType = payload.invoice_type || "debit";
      let newReceived = Number(payload.total_receive ?? 0);
      if (newInvType === "debit" && newReceived <= 0) {
        newReceived = Number(payload.total ?? 0);
      }
      const newCash = newPayMethod === "cash" ? newReceived : 0;
      const cashDelta = Math.round((newCash - oldCash) * 100) / 100;

      if (Math.abs(cashDelta) > 0.001) {
        try {
          const drawerRes = await axios.get("/api/cash-drawer/current");
          if (drawerRes.data?.is_open && drawerRes.data?.session) {
            const invoiceTime = new Date(orig.created_at || orig.date).getTime();
            const shiftTime = new Date(drawerRes.data.session.opened_at).getTime();

            if (invoiceTime < shiftTime) {
              setDrawerPrompt({
                isOpen: true,
                oldCash,
                newCash,
                cashDelta,
                invoiceCreatedAt: orig.created_at || orig.date,
                shiftOpenedAt: drawerRes.data.session.opened_at,
                payload,
                execute: (upd) => executeSave(payload, upd),
              });
              return;
            }
          }
        } catch {}
      }

      await executeSave(payload, true);
    } else {
      await executeSave(payload);
    }
  };

  // --- scroll helpers ---
  const scrollTargetIntoItemsView = (node) => {
    const container = itemsScrollRef.current;
    if (!container || !node) return;
    const target = node.closest?.("tr") || node;
    ensureRowVisible(container, target, { footerSelector: "#wholesale-summary-footer" });
  };

  // --- keyboard nav (Wholesale: product -> batch -> pack_quantity -> unit_quantity -> disc -> pack_bonus -> unit_bonus -> pack_price -> price) ---
  const COLS = [
    "product",
    "batch",
    "pack_quantity",
    "unit_quantity",
    "disc",
    "pack_bonus",
    "unit_bonus",
    "pack_price",
    "price",
  ];
  const focusCell = (row, col, depth = 0) => {
    const map = {
      product: productRefs,
      batch: batchRefs,
      pack_quantity: packQtyRefs,
      unit_quantity: unitQtyRefs,
      pack_bonus: packBonusRefs,
      unit_bonus: unitBonusRefs,
      pack_price: packPriceRefs,
      price: priceRefs,
      disc: discRefs,
    };
    const ref = map[col]?.current?.[row];
    if (!ref) {
      // Virtualized grid: target row not mounted — shift the window to
      // it, then focus once it commits (focusSoon retry mechanism).
      if (depth < 3 && virtualRows.ensureIndex(row)) {
        focusSoon(() => focusCell(row, col, depth + 1));
      }
      return null;
    }
    const input = ref.querySelector?.("input") || ref;
    if (input?.focus) {
      input.focus();
      input.select?.();
    } else if (ref?.focus) {
      ref.focus();
    }
    setFocusedRowIndex(row);
    requestAnimationFrame(() => {
      scrollTargetIntoItemsView(input || ref);
    });
    return input || ref;
  };
  const moveSameCol = (row, col, dir) => {
    const lastIdx = form.items.length - 1;
    if (dir === 1) {
      if (row === lastIdx) {
        addRow();
        focusSoon(() => focusCell(row + 1, "product"));
      } else {
        focusCell(row + 1, col);
      }
    } else if (row > 0) {
      focusCell(row - 1, col);
    }
  };
  const moveNextCol = (row, col) => {
    const i = COLS.indexOf(col);
    if (i < 0) return;
    if (i < COLS.length - 1) focusCell(row, COLS[i + 1]);
    else {
      const lastIdx = form.items.length - 1;
      if (row === lastIdx) {
        addRow();
        focusSoon(() => focusCell(row + 1, COLS[0]));
      } else focusCell(row + 1, COLS[0]);
    }
  };
  const onKeyNav = (e, row, col) => {
    if (e.shiftKey && e.key === "Tab") {
      e.preventDefault();
      const i = COLS.indexOf(col);
      if (i > 0) {
        focusCell(row, COLS[i - 1]);
      } else if (i === 0 && row > 0) {
        focusCell(row - 1, COLS[COLS.length - 1]);
      }
      return;
    }

    if (col === "batch" && (e.key === "ArrowDown" || e.key === "ArrowUp")) return;

    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        moveSameCol(row, col, 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        moveSameCol(row, col, -1);
        break;
      case "Enter":
        e.preventDefault();
        moveNextCol(row, col);
        break;
      default:
        break;
    }
  };

  /* Perf: stable row callbacks. The handlers close over the latest
   * form/products state, so the memoised rows receive useCallback
   * delegates that always call the current render's handler via a
   * ref — identical behaviour, stable identity. */
  const rowHandlersRef = useRef({});
  rowHandlersRef.current = {
    removeRow, handleProductSelect, handleBatchSelect, handleItemChange,
    addRow, fetchProducts, onKeyNav,
  };
  const onRemoveRow = useCallback((i) => rowHandlersRef.current.removeRow(i), []);
  const onProductSelect = useCallback((i, val) => rowHandlersRef.current.handleProductSelect(i, val), []);
  const onBatchSelect = useCallback((i, val, batchObj) => rowHandlersRef.current.handleBatchSelect(i, val, batchObj), []);
  const onItemChange = useCallback((i, field, value) => rowHandlersRef.current.handleItemChange(i, field, value), []);
  const onAddRow = useCallback(() => rowHandlersRef.current.addRow(), []);
  const onRefreshProducts = useCallback((q, opts) => rowHandlersRef.current.fetchProducts(q, opts), []);
  const onRowKeyNav = useCallback((e, row, col) => rowHandlersRef.current.onKeyNav(e, row, col), []);
  const onFocusRow = useCallback((i) => setFocusedRowIndex(i), []);
  const usedBatchesByRow = useMemo(() => computeUsedBatchesByRow(form.items), [form.items]);
  const productsById = productIndex(products);

  /* ===================== R E N D E R ===================== */
  const selectedCustomer = (customers || []).find(
    (c) => String(c.id) === String(form.customer_id)
  );
  const customPricesCount = Object.keys(customerWholesalePrices || {}).length;

  return (
    <>
      <form
        className={`sale-entry sale-entry-form wholesale-entry-form wholesale-invoice-redesign flex flex-col flex-1 h-auto lg:h-[calc(100dvh-130px)] min-h-0 overflow-y-auto lg:overflow-hidden ${
          isDark ? "bg-slate-900" : "bg-white"
        }`}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        onSubmit={(e) => {
          e.preventDefault();
          handleSubmit(e);
        }}
      >
        <DraftRecoveryBanner guard={guard} />
        <InvoiceErrorSummary errors={invoiceErrors} />
        {/* Header */}
        <div
          ref={formArrowRef}
          className={`sale-entry-header shrink-0 sticky top-0 z-20 border-b ${
            isDark ? "border-slate-700" : "border-gray-200"
          }`}
        >
          {/* Branded Banner */}
          <div className="sale-entry-banner px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3">
              <div
                className="w-9 h-9 rounded-xl flex items-center justify-center shadow-inner"
                style={{
                  backgroundColor: "rgba(255,255,255,0.18)",
                  backdropFilter: "blur(4px)",
                }}
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#ffffff"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
                  <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
                  <line x1="12" y1="22.08" x2="12" y2="12" />
                </svg>
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-lg font-extrabold tracking-wide text-white leading-none">
                    {distributionMode ? "Distribution Invoice" : "Wholesale Invoice"}
                  </h2>
                  <span
                    className="px-2 py-0.5 rounded-md text-[9px] font-bold tracking-widest text-white"
                    style={{
                      backgroundColor: "rgba(255,255,255,0.22)",
                      backdropFilter: "blur(4px)",
                    }}
                  >
                    B2B PACK & UNIT
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-md text-[9px] font-bold tracking-widest text-white ${
                      saleId ? "bg-amber-400/90" : "bg-emerald-400/90"
                    }`}
                    style={{ color: "#1e293b" }}
                  >
                    {saleId ? "EDIT" : "CREATE"}
                  </span>
                </div>
                <p className="text-[11px] text-white/85 mt-0.5">
                  {distributionMode
                    ? "Salesman and town remembered on every bill · Products added with the existing product search · Alt+S save"
                    : "Named customer required · Pack & Unit price editable on every line · Alt+S save · Enter = next field"}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {!saleId && (
                <InvoiceDraftIndicator
                  saveStatus={draftHook.saveStatus}
                  lastSavedAt={draftHook.lastSavedAt}
                  saveError={draftHook.saveError}
                  draftsCount={draftHook.draftsList.length}
                  activeDraftTitle={draftHook.activeDraft?.title}
                  onOpenDrafts={() => draftHook.setIsDraftsModalOpen(true)}
                  onSaveDraft={() => draftHook.holdAndNew()}
                />
              )}

              {/* Invoice Type Segmented Control */}
              <div className="sale-type-toggle flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Invoice payment type">
                {["debit", "credit"].map((type) => {
                  const active = form.invoice_type === type;
                  return (
                    <button
                      key={type}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => handleInvoiceTypeChange(type)}
                      className={`karobar-tab sale-type-option text-xs font-semibold ${
                        active
                          ? "is-active shadow-sm"
                          : "hover:bg-black/5 dark:hover:bg-white/5"
                      }`}
                      aria-pressed={active}
                    >
                      {active && <CheckIcon aria-hidden="true" />}
                      <span>{type === "debit" ? "Debit (Cash)" : "Credit (Ledger)"}</span>
                    </button>
                  );
                })}
              </div>

              <button
                type="submit"
                className={`px-4 py-2 text-[11px] font-bold transition-all duration-200 ${btnPrimary.className}`}
                style={btnPrimary.style}
              >
                {saleId ? "Update (Alt+S)" : "Create (Alt+S)"}
              </button>
            </div>
          </div>
        </div>

        {/* Main workspace: Full-width Top Details + Full-width Items Table + Bottom Summary Footer */}
        <div
          className={`sale-entry-workspace flex-1 min-h-0 flex flex-col gap-2 p-2 overflow-visible lg:overflow-hidden ${
            isDark ? "bg-slate-900" : "bg-slate-50/50"
          }`}
        >
          {/* FULL-WIDTH TOP + ITEMS SECTION */}
          <div className="flex flex-col min-h-0 flex-1 gap-1.5 overflow-hidden">
            {/* Top Banner Details Card */}
            <div
              className={`sale-entry-details px-3 py-2 rounded-xl border shrink-0 ${
                isDark
                  ? "bg-slate-800/80 border-slate-700"
                  : "bg-white border-gray-200 shadow-2xs"
              }`}
            >
              <div className="wholesale-section-heading">
                <span>1 · Customer &amp; invoice details</span>
                <span className="wholesale-section-hint">Prices you enter are remembered for this customer</span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-6 lg:grid-cols-[repeat(14,minmax(0,1fr))] gap-2 items-end">
                <div className="col-span-1 sm:col-span-2 lg:col-span-2">
                  <label className="flex items-center justify-between text-[9.5px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-0.5">
                    <span>Posted #</span>
                    <span className="text-[11px] font-medium lowercase opacity-75">auto</span>
                  </label>
                  <input
                    type="text"
                    readOnly
                    tabIndex={-1}
                    value={form.posted_number || ""}
                    placeholder={saleId ? "" : "Auto on Save"}
                    autoComplete="off"
                    className="sale-readonly-field w-full h-7 rounded-md px-2 text-xs font-mono"
                  />
                </div>

                <div className="col-span-1 sm:col-span-2 lg:col-span-2">
                  <label className="block text-[9.5px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-0.5">
                    Date
                  </label>
                  <ModernDatePicker
                    value={form.date ?? ""}
                    onChange={(v) => handleHeaderChange({ target: { name: "date", value: v } })}
                    isClearable={false}
                    size="xs"
                  />
                </div>

                <div
                  className={`col-span-2 sm:col-span-2 ${
                    isPharmacy ? "lg:col-span-4" : "lg:col-span-10"
                  }`}
                >
                  <label className="flex items-center justify-between text-[9.5px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-0.5">
                    <span>{distributionMode ? "Distribution Customer * — named (no Walk-In)" : "Wholesale Customer * — named (no Walk-In)"}</span>
                    {customPricesCount > 0 && (
                      <span className="text-[9px] font-bold text-emerald-600 dark:text-emerald-400">
                        {customPricesCount} Contracted Rate{customPricesCount === 1 ? "" : "s"}
                      </span>
                    )}
                  </label>
                  <button
                    ref={customerSelectRef}
                    type="button"
                    data-testid="wholesale-customer-select"
                    aria-invalid={customerError || undefined}
                    onClick={() => setCustomerSearchOpen(true)}
                    className={`wholesale-customer-select w-full h-9 px-3 rounded-lg border-2 text-left text-[13px] flex items-center justify-between transition-all ${
                      customerError
                        ? "border-red-500 bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-200 ring-2 ring-red-300/60"
                        : selectedCustomer
                        ? "border-blue-500 bg-blue-50/80 dark:bg-blue-900/30 text-blue-700 dark:text-blue-200"
                        : "border-amber-400 bg-amber-50/70 dark:bg-amber-950/30 text-gray-800 dark:text-gray-200 hover:border-blue-400"
                    }`}
                    title={
                      selectedCustomer?.name ||
                      (form.customer_id ? `Customer #${form.customer_id}` : "Select customer...")
                    }
                  >
                    <span className="truncate font-medium flex items-center gap-1.5">
                      <svg
                        width="13"
                        height="13"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="shrink-0 text-blue-500"
                      >
                        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                        <circle cx="12" cy="7" r="4" />
                      </svg>
                      <span className="truncate">
                        {selectedCustomer?.name ||
                          (form.customer_id
                            ? `Customer #${form.customer_id}`
                            : "Select named wholesale customer…")}
                      </span>
                    </span>
                    <span className="text-[11px] font-semibold shrink-0">
                      {selectedCustomer ? "Change" : "Search / Add"}
                    </span>
                  </button>
                  {customerError || !form.customer_id ? (
                    <p role="alert" className={`mt-1 text-[11px] font-semibold leading-snug ${customerError ? "text-red-600 dark:text-red-400" : "text-amber-700 dark:text-amber-300"}`}>
                      Required: wholesale cannot be saved for Walk-In, the default customer, or with no customer.
                    </p>
                  ) : (
                    <p className="mt-1 text-[11px] leading-snug text-emerald-700 dark:text-emerald-300">
                      Line prices are saved for {selectedCustomer?.name || "this customer"} and auto-filled on the next bill.
                    </p>
                  )}
                  {advanceTaxSettings?.enabled && selectedCustomer && (
                    <p className={`mt-1 text-[11px] font-semibold leading-snug ${advanceAtlStatus === "unknown" ? "text-amber-700 dark:text-amber-300" : "text-emerald-700 dark:text-emerald-300"}`}>
                      {ATL_LABELS[advanceAtlStatus]}
                      {advanceAtlStatus === "exempt"
                        ? " — no advance tax 236H"
                        : ` — advance tax 236H @${advanceRate}% (${advanceMode === "absorb" ? "absorbed by us" : advanceMode === "none" ? "not charged on this bill" : "charged to customer"})`}
                      {advanceAtlStatus === "unknown" ? ". Verify ATL status on the customer page." : ""}
                    </p>
                  )}
                </div>

                {isPharmacy && (
                  <div className="col-span-1 sm:col-span-3 lg:col-span-2">
                    <label className="block text-[9.5px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-0.5">
                      Doctor
                    </label>
                    <button
                      type="button"
                      onClick={() => setDoctorSearchOpen(true)}
                      title="Search doctor (Ctrl+O)"
                      className="w-full h-7 border border-gray-300 dark:border-slate-600 rounded-md px-2 text-xs bg-white dark:bg-slate-700 text-gray-900 dark:text-slate-100 text-left truncate"
                    >
                      {selectedDoctor
                        ? `${selectedDoctor.name}${selectedDoctor.pmdc_number ? ` (${selectedDoctor.pmdc_number})` : ""}`
                        : (form.doctor_name || "Doctor — Ctrl+O to search")}
                    </button>
                  </div>
                )}

                {isPharmacy && (
                  <div className="col-span-1 sm:col-span-3 lg:col-span-2">
                    <label className="block text-[9.5px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-0.5">
                      Patient
                    </label>
                    <input
                      type="text"
                      name="patient_name"
                      value={form.patient_name ?? ""}
                      placeholder="Patient"
                      onChange={handleHeaderChange}
                      autoComplete="off"
                      className="w-full h-7 border border-gray-300 dark:border-slate-600 rounded-md px-2 text-xs bg-white dark:bg-slate-700 text-gray-900 dark:text-slate-100"
                    />
                  </div>
                )}

                {/* Prescription: small, right after Doctor/Patient (Malik) */}
                <div className="col-span-2 sm:col-span-3 lg:col-span-2 min-w-0">
                  <label className="block text-[9.5px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-0.5" title="Drag from WhatsApp chat or drop image/PDF">Prescription</label>
                  <PrescriptionUploader
                    invoiceId={saleId ? Number(saleId) : null}
                    inline
                    patientName={form.patient_name}
                  customerName={selectedCustomer?.name}
                  onStagedChange={(ids) => { prescriptionIdsRef.current = ids; }}
                  />
                </div>


                {/* Customer Credit / Balance Strip (always visible when customer has balance or in credit mode) */}
                {(form.invoice_type === "credit" ||
                  Number(customerCreditSummary?.current_balance || 0) > 0 ||
                  selectedCustomer?.credit_status === "on_hold" ||
                  selectedCustomer?.credit_status === "blocked") && (
                  <div className="col-span-full py-1.5 px-3 rounded-md bg-amber-50/90 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-3 flex-wrap">
                      <span className="font-semibold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                        <span>Credit Status:</span>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                            selectedCustomer?.credit_status === "blocked"
                              ? "bg-red-100 text-red-700 dark:bg-red-900/60 dark:text-red-300"
                              : selectedCustomer?.credit_status === "on_hold"
                              ? "bg-yellow-100 text-yellow-800 dark:bg-yellow-900/60 dark:text-yellow-300"
                              : "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300"
                          }`}
                        >
                          {selectedCustomer?.credit_status || "active"}
                        </span>
                      </span>
                      <span className="text-gray-600 dark:text-gray-300">
                        Terms:{" "}
                        <strong>
                          {(selectedCustomer?.wholesale_credit_days ?? selectedCustomer?.credit_days)
                            ? `${selectedCustomer.wholesale_credit_days ?? selectedCustomer.credit_days} days`
                            : "Immediate"}
                        </strong>
                      </span>
                      <span className="text-gray-600 dark:text-gray-300">
                        Credit Limit:{" "}
                        <strong>
                          {Number(selectedCustomer?.wholesale_credit_limit ?? selectedCustomer?.credit_limit) > 0
                            ? `Rs. ${Number(selectedCustomer.wholesale_credit_limit ?? selectedCustomer.credit_limit).toLocaleString()}`
                            : "Unlimited"}
                        </strong>
                      </span>
                      {customerCreditSummary && (
                        <>
                          <span className="text-gray-600 dark:text-gray-300">
                            Prev. Balance:{" "}
                            <strong className="font-mono">
                              Rs. {Number(customerCreditSummary.current_balance || 0).toLocaleString()}
                            </strong>
                          </span>
                          {Number(selectedCustomer?.wholesale_credit_limit ?? selectedCustomer?.credit_limit) > 0 && (
                            <span
                              className={`font-semibold ${
                                customerCreditSummary.available_credit <= 0
                                  ? "text-red-600 dark:text-red-400"
                                  : "text-emerald-600 dark:text-emerald-400"
                              }`}
                            >
                              Available Credit: Rs.{" "}
                              {Number(customerCreditSummary.available_credit || 0).toLocaleString()}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                    {form.invoice_type === "credit" && (
                      <div className="flex items-center gap-2">
                        <label className="text-[10px] font-bold text-gray-600 dark:text-gray-300 uppercase tracking-wider">
                          Due Date:
                        </label>
                        <ModernDatePicker
                          size="h6"
                          value={form.due_date || ""}
                          onChange={(v) => handleHeaderChange({ target: { name: "due_date", value: v } })}
                        />
                      </div>
                    )}
                  </div>
                )}

                {distributionMode && (
                  <div className="col-span-full">
                    <DistributionInvoiceHeader
                      customer={selectedCustomer}
                      value={form}
                      onChange={(patch) => setForm((prev) => ({ ...prev, ...patch }))}
                      towns={distributionTowns}
                      salesmen={distributionSalesmen}
                      medReps={distributionMedReps}
                      doctors={distributionDoctors}
                      licenceMode={distribution.licenceMode}
                      warnDays={distribution.warnDays}
                      doctorLabel={distribution.doctorLabel}
                    />
                  </div>
                )}

                {/* Row 2: Remarks + Items & Units Counter */}
                <div className="col-span-2 sm:col-span-4 lg:col-span-10">
                  <label className="block text-[9.5px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-0.5">
                    Remarks / Delivery Note
                  </label>
                  <input
                    type="text"
                    name="remarks"
                    value={form.remarks ?? ""}
                    placeholder="B2B wholesale remarks, bilty #, transporter, or delivery notes..."
                    onChange={handleHeaderChange}
                    autoComplete="off"
                    className="w-full h-7 border border-gray-300 dark:border-slate-600 rounded-md px-2 text-xs bg-white dark:bg-slate-700 text-gray-900 dark:text-slate-100"
                  />
                </div>

                <div className="col-span-2 sm:col-span-2 lg:col-span-4">
                  <label className="flex items-center justify-between text-[9.5px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-0.5">
                    <span>Order Breakdown</span>
                    <span className="text-[11px] font-medium lowercase opacity-75">live</span>
                  </label>
                  <div className="sale-readonly-field w-full h-7 rounded-md px-2 text-[11px] font-bold flex items-center justify-between font-mono">
                    <span>
                      {form.items.filter((r) => r.product_id).length || form.items.length}{" "}
                      {form.items.length === 1 ? "line" : "lines"}
                    </span>
                    <span className="text-blue-600 dark:text-blue-400">
                      {invoiceQtySummary.totalPacks}P + {invoiceQtySummary.totalLooseUnits}U (
                      {invoiceQtySummary.totalBilledUnits})
                      {invoiceQtySummary.totalBonusUnits > 0
                        ? ` +${
                            invoiceQtySummary.totalPackBonus > 0
                              ? `${invoiceQtySummary.totalPackBonus}PB`
                              : ""
                          }${
                            invoiceQtySummary.totalPackBonus > 0 &&
                            invoiceQtySummary.totalUnitBonus > 0
                              ? "+"
                              : ""
                          }${
                            invoiceQtySummary.totalUnitBonus > 0
                              ? `${invoiceQtySummary.totalUnitBonus}UB`
                              : ""
                          } (${invoiceQtySummary.totalBonusUnits}B)`
                        : ""}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Items Table Card */}
            <div className="flex flex-col min-h-0 flex-1">
              <div className="flex items-center justify-between mb-1 px-0.5">
                <div
                  className={`wholesale-items-heading text-[11px] font-bold tracking-wide uppercase ${
                    isDark ? "text-slate-300" : "text-gray-700"
                  }`}
                >
                  2 · Line items — packs, loose units &amp; bonus
                </div>
                <div className="flex items-center gap-3 text-[11px]">
                  <span className="font-semibold text-blue-700 dark:text-blue-300">
                    ✎ Pack Price &amp; Unit Price are editable — type your own rate for this customer
                  </span>
                  <span className="inline-flex items-center gap-1.5 font-medium text-gray-600 dark:text-slate-300">
                    <span className="w-2.5 h-2.5 rounded-xs border border-blue-500 bg-white dark:bg-slate-700 inline-block" />
                    <span>Editable Field</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5 font-medium text-gray-400 dark:text-slate-400">
                    <span className="w-2.5 h-2.5 rounded-xs border border-dashed border-gray-400 dark:border-slate-500 bg-gray-100 dark:bg-slate-800/80 inline-block" />
                    <span>Auto / Read-only</span>
                  </span>
                </div>
              </div>

              <div
                ref={itemsScrollRef}
                className={`sale-entry-items flex-1 overflow-auto relative ${
                  isDark ? "border-slate-700 bg-slate-800" : "border-gray-200 bg-white"
                }`}
              >
                <table
                  className="invoice-repeater-table w-full min-w-[920px] text-[11px] lg:table-fixed border-collapse"
                  autoComplete="off"
                >
                  <thead
                    className={`sticky top-0 z-20 ${
                      isDark
                        ? "bg-slate-800/95 backdrop-blur-xs border-slate-700"
                        : "bg-white/95 backdrop-blur-xs border-gray-200"
                    } border-b`}
                  >
                    <tr className="[&>th]:text-left">
                      <th
                        className={`w-6 text-center ${
                          isDark ? "text-rose-400" : "text-red-600"
                        }`}
                      >
                        DEL
                      </th>
                      <th className="w-6 text-center sale-th-readonly">#</th>
                      <th className="min-w-[220px] w-[25%] sale-th-editable">Product *</th>
                      <th className="w-10 text-center sale-th-readonly" title="Pack Size (Auto)">
                        PSize
                      </th>
                      <th className="w-18 sale-th-editable">Batch</th>
                      <th className="w-[74px] text-center sale-th-readonly" title="Expiry Date (Auto)">
                        Expiry
                      </th>
                      <th
                        className="w-16 text-center sale-th-readonly"
                        title="Available Stock in Packs & Units (Auto)"
                      >
                        Avail (P/U)
                      </th>
                      <th
                        className="w-12 text-center sale-th-editable"
                        title="Number of Packs (Auto-syncs with Unit.Q)"
                      >
                        Pack.Q
                      </th>
                      <th
                        className="w-12 text-center sale-th-editable"
                        title="Number of Units (Auto-syncs with Pack.Q)"
                      >
                        Unit.Q
                      </th>
                      <th
                        className="w-12 text-center sale-th-editable"
                        title="Item Discount Percentage"
                      >
                        Disc %
                      </th>
                      <th
                        className="w-11 text-center sale-th-editable"
                        title="Free Bonus Packs (Auto-syncs with Unit.B; deducted from stock & COGS)"
                      >
                        Pack.B
                      </th>
                      <th
                        className="w-11 text-center sale-th-editable"
                        title="Free Bonus Units (Auto-syncs with Pack.B; deducted from stock & COGS)"
                      >
                        Unit.B
                      </th>
                      <th
                        className="w-13 text-center sale-th-readonly"
                        title="Total Units Out (Billed Units + Bonus Units)"
                      >
                        Tot.U
                      </th>
                      <th
                        className="w-24 text-center sale-th-editable wholesale-price-th"
                        title="Editable wholesale pack price — type your own rate; saved for this customer on save"
                      >
                        Pack Price ✎ *
                      </th>
                      <th
                        className="w-24 text-center sale-th-editable wholesale-price-th"
                        title="Editable wholesale unit price — type your own rate; saved for this customer on save"
                      >
                        Unit Price ✎ *
                      </th>
                      <th
                        className="w-14 text-center sale-th-readonly"
                        title="Live Margin % from Average Cost"
                      >
                        Margin %
                      </th>
                      <th
                        className="w-20 text-center sale-th-readonly"
                        title="Row Sub Total (Auto)"
                      >
                        Sub Total
                      </th>
                      <th className="w-6 text-center">+</th>
                    </tr>
                  </thead>
                  <tbody ref={itemsTbodyRef} className="[&>tr>td]:py-1.5 [&>tr>td]:px-1" onFocusCapture={(e) => { const tr = e.target.closest?.("tr[data-row-index]"); if (tr) virtualRows.noteFocus(Number(tr.dataset.rowIndex)); }}>
                    {virtualRows.win.topSpacer > 0 && (<tr aria-hidden="true"><td colSpan={18} style={{ height: virtualRows.win.topSpacer, padding: 0, border: 0 }} /></tr>)}
                    {form.items.slice(virtualRows.win.start, virtualRows.win.end).map((it, sliceIdx) => { const i = virtualRows.win.start + sliceIdx; return (
                      <WholesaleInvoiceRow
                        key={it.id}
                        it={it}
                        i={i}
                        isDark={isDark}
                        rowId={invoiceErrors.rowId(i)}
                        rowMessages={invoiceErrors.rowMessages(i)}
                        productValue={productsById.get(String(it.product_id)) || it.product || (it.product_name ? { id: it.product_id, name: it.product_name } : it.product_id)}
                        taxedProduct={productsById.get(String(it.product_id)) || it.product}
                        products={products}
                        batches={mappedRowBatches(batchesByProduct[it.product_id])}
                        usedBatches={usedBatchesByRow[i] || []}
                        liveMargin={computeRowMargin(it)}
                        unitCost={getRowUnitCost(it)}
                        invalidPrice={Boolean(invalidPriceRows[i])}
                        productRefs={productRefs}
                        batchRefs={batchRefs}
                        packQtyRefs={packQtyRefs}
                        unitQtyRefs={unitQtyRefs}
                        discRefs={discRefs}
                        packBonusRefs={packBonusRefs}
                        unitBonusRefs={unitBonusRefs}
                        packPriceRefs={packPriceRefs}
                        priceRefs={priceRefs}
                        removeRow={onRemoveRow}
                        handleProductSelect={onProductSelect}
                        handleBatchSelect={onBatchSelect}
                        handleItemChange={onItemChange}
                        addRow={onAddRow}
                        fetchProducts={onRefreshProducts}
                        onKeyNav={onRowKeyNav}
                        onFocusRow={onFocusRow}
                      />
                    ); })}
                    {virtualRows.win.bottomSpacer > 0 && (<tr aria-hidden="true"><td colSpan={18} style={{ height: virtualRows.win.bottomSpacer, padding: 0, border: 0 }} /></tr>)}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* BOTTOM: Wholesale Summary Footer */}
          <div id="wholesale-summary-footer" className="shrink-0 lg:sticky lg:bottom-0 z-10">
            <div
              className={`sale-entry-summary rounded-xl overflow-hidden border shadow-[0_-4px_16px_-6px_rgba(0,0,0,0.14)] ${
                isDark
                  ? "bg-slate-800 border-slate-700"
                  : "bg-white border-gray-200"
              }`}
            >
              <div className="px-3 py-2 text-xs">
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-12 gap-3 items-center">
                  {/* Col 1 (lg:4): Adjustments & Focused Row Margin */}
                  <div className="lg:col-span-4 flex flex-col gap-1.5">
                    <div className="flex items-center justify-between">
                      <span className="wholesale-totals-heading text-[10px] font-bold uppercase tracking-wider text-gray-400 dark:text-slate-400">
                        3 · Totals &amp; payment
                      </span>
                      <div className="flex items-center gap-2">
                        <span
                          className="text-xs font-extrabold uppercase tracking-wide"
                          style={{ color: "#dc2626" }}
                        >
                          Row Margin %:
                        </span>
                        <span
                          className="px-2.5 py-0.5 rounded-md text-base sm:text-lg font-black font-mono border-2 border-red-500 bg-red-50 dark:bg-red-950/60 shadow-2xs"
                          style={{ color: isDark ? "#f87171" : "#dc2626" }}
                        >
                          {marginPct ? `${marginPct}%` : "—"}
                        </span>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 items-end">
                      <div>
                        <label className="block text-[9px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400 mb-0.5">
                          Disc %
                        </label>
                        <input
                          type="text"
                          name="discount_percentage"
                          inputMode="decimal"
                          placeholder="0"
                          value={form.discount_percentage ?? ""}
                          onChange={handleHeaderChange}
                          onBlur={(e) => {
                            const v = e.target.value;
                            if (v !== "" && v !== "-" && v !== "-.") {
                              const num = Number(v);
                              if (Number.isFinite(num)) {
                                handleHeaderChange({
                                  target: { name: "discount_percentage", value: num.toFixed(2) },
                                });
                              }
                            }
                          }}
                          autoComplete="off"
                          className={`w-full h-7 border rounded-md px-1.5 text-right font-mono text-xs ${
                            isDark
                              ? "border-slate-600 bg-slate-700 text-slate-200"
                              : "border-gray-300 bg-white text-gray-800"
                          }`}
                        onFocus={(e) => e.target.select()}
                        />
                      </div>

                      <div>
                        <label className="block text-[9px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400 mb-0.5">
                          Disc Amt
                        </label>
                        <input
                          type="text"
                          name="discount_amount"
                          inputMode="decimal"
                          placeholder="0.00"
                          value={form.discount_amount ?? ""}
                          onChange={handleHeaderChange}
                          autoComplete="off"
                          className={`w-full h-7 border rounded-md px-1.5 text-right font-mono font-semibold text-xs ${
                            isDark
                              ? "border-slate-600 bg-slate-700 text-slate-200"
                              : "border-gray-300 bg-white text-gray-800"
                          }`}
                        onFocus={(e) => e.target.select()}
                        />
                      </div>

                      <div>
                        <label className="block text-[9px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400 mb-0.5">
                          Tax %
                        </label>
                        <input
                          type="text"
                          name="tax_percentage"
                          inputMode="decimal"
                          placeholder="0"
                          value={form.tax_percentage ?? ""}
                          onChange={handleHeaderChange}
                          autoComplete="off"
                          className={`w-full h-7 border rounded-md px-1.5 text-right font-mono text-xs ${
                            isDark
                              ? "border-slate-600 bg-slate-700 text-slate-200"
                              : "border-gray-300 bg-white text-gray-800"
                          }`}
                        onFocus={(e) => e.target.select()}
                        />
                      </div>

                      <div>
                        <label className="block text-[9px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400 mb-0.5">
                          Tax Amt
                        </label>
                        <input
                          type="text"
                          name="tax_amount"
                          inputMode="decimal"
                          placeholder="0.00"
                          value={form.tax_amount ?? ""}
                          onChange={handleHeaderChange}
                          autoComplete="off"
                          className={`w-full h-7 border rounded-md px-1.5 text-right font-mono font-semibold text-xs ${
                            isDark
                              ? "border-slate-600 bg-slate-700 text-slate-200"
                              : "border-gray-300 bg-white text-gray-800"
                          }`}
                        onFocus={(e) => e.target.select()}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Col 2 (lg:3): Totals Breakdown Banner */}
                  <div className="lg:col-span-3">
                    <div
                      className="px-3 py-2 rounded-lg border"
                      style={{
                        background: `linear-gradient(135deg, ${themeColors.primary}14, ${themeColors.primaryHover}22)`,
                        borderColor: `${themeColors.primary}33`,
                      }}
                    >
                      <div className="flex items-center justify-between text-[11px]">
                        <span className={isDark ? "text-slate-400" : "text-gray-500"}>
                          Gross Amount
                        </span>
                        <span
                          className={`font-bold font-mono ${
                            isDark ? "text-slate-200" : "text-gray-800"
                          }`}
                        >
                          {form.gross_amount ?? 0}
                        </span>
                      </div>
                      {Number(form.advance_tax_amount || 0) > 0 && (
                        <div className="flex items-center justify-between text-[10px] mt-0.5">
                          <span className="text-emerald-700 dark:text-emerald-300 font-mono font-bold">
                            Adv tax 236H @{form.advance_tax_rate}%{form.advance_tax_mode === "absorb" ? " (absorbed)" : ""}: +{Number(form.advance_tax_amount).toFixed(2)}
                          </span>
                          <select
                            aria-label="Advance tax mode for this bill"
                            value={advanceMode}
                            onChange={(e) => setAdvanceTaxModeOverride(e.target.value)}
                            className="ml-2 h-6 rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-700 text-[10px] font-bold text-gray-800 dark:text-slate-100 px-1"
                          >
                            <option value="charge">Charge customer</option>
                            <option value="absorb">Absorb</option>
                            <option value="none">None</option>
                          </select>
                        </div>
                      )}
                      {(Number(form.discount_amount || 0) > 0 ||
                        Number(form.tax_amount || 0) > 0) && (
                        <div className="flex items-center justify-between text-[10px] mt-0.5">
                          {Number(form.discount_amount || 0) > 0 && (
                            <span className="text-red-500 dark:text-red-400 font-mono">
                              Disc: −{form.discount_amount}
                            </span>
                          )}
                          {Number(form.tax_amount || 0) > 0 && (
                            <span className="text-gray-600 dark:text-slate-300 font-mono">
                              Tax: +{form.tax_amount}
                            </span>
                          )}
                        </div>
                      )}
                      <div
                        className="flex items-center justify-between border-t border-dashed pt-1 mt-1"
                        style={{ borderColor: `${themeColors.primary}33` }}
                      >
                        <span
                          className={`text-xs font-extrabold uppercase tracking-wide ${
                            isDark ? "text-slate-200" : "text-gray-800"
                          }`}
                        >
                          Net Total
                        </span>
                        <span
                          className="text-lg font-black leading-none font-mono"
                          style={{ color: themeColors.primary }}
                        >
                          {form.total ?? 0}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Col 3 (lg:3): Payment Account & Cash Given */}
                  <div className="lg:col-span-3 flex flex-col gap-1.5">
                    <InsuranceSplitSelect
                      compact
                      customerId={form.customer_id}
                      customerName={selectedCustomer?.name}
                      billTotal={billTotal}
                      value={insuranceSelection}
                      onChange={handleInsuranceChange}
                    />
                    {!saleId && (
                      <LoyaltyRedeem
                        compact
                        customerId={form.customer_id}
                        customerName={selectedCustomer?.name}
                        billTotal={patientAmount}
                        points={loyaltyRedeemPoints}
                        onChange={handleLoyaltyPointsChange}
                      />
                    )}
                    <PaymentAccountSelector
                      paymentMethod={effectivePaymentMethod({
                        invoiceType: form.invoice_type,
                        totalReceive: form.invoice_type === "credit" ? form.total_receive : 1,
                        method: form.payment_method,
                      })}
                      accountId={form.account_id || null}
                      onChange={({ payment_method, account_id }) => {
                        setForm((prev) => ({
                          ...prev,
                          payment_method,
                          account_id,
                        }));
                      }}
                      layout="compact"
                      showBalance={true}
                    />

                    <div className="flex items-center gap-1.5 flex-wrap">
                      <div className="flex items-center gap-1.5 flex-1 min-w-[140px]">
                        <label
                          className={`font-bold text-[10px] uppercase shrink-0 ${
                            isDark ? "text-slate-300" : "text-gray-600"
                          }`}
                        >
                          Cash Given
                        </label>
                        <input
                          type="text"
                          inputMode="numeric"
                          placeholder={form.invoice_type === "debit" ? String(payableAfterLoyalty) : "0"}
                          value={form.cash_given ?? ""}
                          onChange={(e) => handleCashGivenChange(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              handleSubmit(e);
                            }
                          }}
                          autoComplete="off"
                          className={`w-full h-7 border-2 rounded-md px-2 text-right font-extrabold font-mono text-xs transition-all ${
                            isDark
                              ? "border-blue-500/60 bg-slate-700 text-blue-300 focus:border-blue-400"
                              : "border-blue-400 bg-blue-50/50 text-blue-900 focus:border-blue-600 focus:bg-white"
                          }`}
                        onFocus={(e) => e.target.select()}
                        />
                      </div>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleCashGivenChange(String(payableAfterLoyalty))}
                          className="px-1.5 py-1 rounded text-[9.5px] font-semibold bg-gray-100 hover:bg-gray-200 dark:bg-slate-700 dark:hover:bg-slate-600 text-gray-700 dark:text-gray-200 transition-colors"
                          title="Exact bill amount"
                        >
                          Exact
                        </button>
                        {[1000, 5000, 10000].map((note) => (
                          <button
                            key={note}
                            type="button"
                            onClick={() => handleCashGivenChange(String(note))}
                            className="px-1.5 py-1 rounded text-[9.5px] font-semibold bg-gray-100 hover:bg-gray-200 dark:bg-slate-700 dark:hover:bg-slate-600 text-gray-700 dark:text-gray-200 transition-colors"
                          >
                            {note}
                          </button>
                        ))}
                        {form.cash_given !== "" && form.cash_given !== undefined && (
                          <button
                            type="button"
                            onClick={() => handleCashGivenChange("")}
                            className="px-1 py-0.5 rounded text-[9.5px] text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors font-bold"
                            title="Clear cash given"
                          >
                            ✕
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Col 4 (lg:2): Received, Remaining Due & Submit Button */}
                  <div className="lg:col-span-2 flex flex-col gap-1.5">
                    <div className="grid grid-cols-2 gap-1.5 items-end">
                      <div>
                        <label className="block text-[9px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400 mb-0.5">
                          Received
                        </label>
                        <input
                          type="text"
                          name="total_receive"
                          inputMode="numeric"
                          readOnly={form.invoice_type === "debit"}
                          value={form.total_receive ?? ""}
                          onChange={(e) => {
                            if (form.invoice_type === "debit") return;
                            const v = sanitizeNumberInput(e.target.value, true, false);
                            setReceiveTouched(true);
                            setForm((prev) => ({ ...prev, total_receive: v }));
                          }}
                          onBlur={() => {
                            if (form.invoice_type === "debit") return;
                            setForm((prev) => ({
                              ...prev,
                              total_receive: String(Math.round(Number(prev.total_receive || 0))),
                            }));
                          }}
                          autoComplete="off"
                          className={`w-full h-7 border rounded-md px-1.5 text-right font-mono font-semibold text-xs ${
                            isDark
                              ? "border-slate-600 bg-slate-700 text-slate-200"
                              : "border-gray-300 bg-white text-gray-800"
                          } ${
                            form.invoice_type === "debit"
                              ? isDark
                                ? "cursor-not-allowed bg-slate-800"
                                : "bg-gray-100 cursor-not-allowed"
                              : ""
                          }`}
                        />
                      </div>

                      <div>
                        <label className="block text-[9px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400 mb-0.5">
                          {cashGivenNum !== null && cashGivenNum > 0 && changeToReturn > 0
                            ? "Change Return"
                            : form.invoice_type === "credit" && excessCredit > 0
                            ? "Ledger Credit"
                            : "Remaining Due"}
                        </label>
                        <div
                          className={`sale-readonly-field h-7 flex items-center justify-end px-2 rounded-md text-xs font-extrabold font-mono ${
                            cashGivenNum !== null && cashGivenNum > 0 && changeToReturn > 0
                              ? "!text-emerald-600 dark:!text-emerald-400"
                              : remainingDue > 0
                              ? "!text-amber-600 dark:!text-amber-400"
                              : "!text-emerald-600 dark:!text-emerald-400"
                          }`}
                        >
                          {cashGivenNum !== null && cashGivenNum > 0 && changeToReturn > 0
                            ? formatCurrency
                              ? formatCurrency(changeToReturn)
                              : changeToReturn
                            : form.invoice_type === "credit" && excessCredit > 0
                            ? `+${excessCredit}`
                            : remainingDue}
                        </div>
                      </div>
                    </div>

                    <button
                      type="submit"
                      className={`w-full h-8 text-xs font-bold rounded-lg transition-all duration-200 ${btnPrimary.className}`}
                      style={btnPrimary.style}
                    >
                      {saleId ? "Update Wholesale Sale" : "Create Wholesale Sale"}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Mobile Sticky Bottom Bar */}
          <div
            className={`lg:hidden sticky bottom-0 z-20 px-3 py-2 rounded-xl border flex items-center justify-between gap-2 shadow-lg ${
              isDark
                ? "bg-slate-800/95 border-slate-700 text-slate-100 backdrop-blur-md"
                : "bg-white/95 border-gray-200 text-gray-900 backdrop-blur-md"
            }`}
          >
            <div>
              <span className="block text-[9px] font-bold uppercase tracking-wider text-gray-400 dark:text-slate-400">
                Net Payable
              </span>
              <span
                className="text-sm font-black font-mono"
                style={{ color: themeColors.primary }}
              >
                Rs. {form.total ?? 0}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() =>
                  document
                    .getElementById("wholesale-summary-footer")
                    ?.scrollIntoView({ behavior: "smooth" })
                }
                className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-bold ${
                  isDark
                    ? "border-slate-600 bg-slate-700 text-slate-200"
                    : "border-gray-300 bg-gray-100 text-gray-700"
                }`}
              >
                Tender
              </button>
              <button
                type="submit"
                className={`px-3 py-1.5 text-[11px] font-bold rounded-lg transition-all duration-200 ${btnPrimary.className}`}
                style={btnPrimary.style}
              >
                {saleId ? "Update" : "Save"}
              </button>
            </div>
          </div>
        </div>
      </form>

      {/* Customer Search Modal */}
      <CustomerSearch
        isOpen={customerSearchOpen}
        onClose={() => setCustomerSearchOpen(false)}
        onSelect={(customer) => {
          handleCustomerChange(customer?.id || "", customer);
          setCustomerSearchOpen(false);
        }}
        onCreate={(customer) => {
          handleCustomerChange(customer?.id || "", customer);
          setCustomerSearchOpen(false);
        }}
      />

      {/* Doctor Search Modal */}
      <DoctorSearch
        isOpen={doctorSearchOpen}
        onClose={() => setDoctorSearchOpen(false)}
        onSelect={handleDoctorSelect}
        onCreate={handleDoctorSelect}
        onClear={handleClearDoctor}
        hasSelectedDoctor={Boolean(selectedDoctor)}
      />

      <Suspense fallback={null}>
        {/* Held Drafts Modal */}
        {draftHook.isDraftsModalOpen && (
          <InvoiceDraftsModal
            isOpen={draftHook.isDraftsModalOpen}
            onClose={() => draftHook.setIsDraftsModalOpen(false)}
            drafts={draftHook.draftsList}
            activeDraftId={draftHook.activeDraftId}
            onResumeDraft={(id) => draftHook.loadDraft(id)}
            onDiscardDraft={(id) => draftHook.discardDraft(id)}
            onStartBlank={handleStartBlank}
            type="sale_wholesale"
          />
        )}

        {/* Pre-Shift Edit Cash Drawer Prompt */}
        {!!drawerPrompt?.isOpen && (
          <PreShiftDrawerPromptModal
            isOpen={!!drawerPrompt?.isOpen}
            onClose={() => setDrawerPrompt(null)}
            onConfirm={(updateDrawer) => {
              const fn = drawerPrompt?.execute;
              setDrawerPrompt(null);
              if (fn) fn(updateDrawer);
            }}
            oldCash={drawerPrompt?.oldCash}
            newCash={drawerPrompt?.newCash}
            cashDelta={drawerPrompt?.cashDelta}
            invoiceCreatedAt={drawerPrompt?.invoiceCreatedAt}
            shiftOpenedAt={drawerPrompt?.shiftOpenedAt}
          />
        )}

        {/* Credit Limit / Status Approval Override Modal */}
        {!!clinicalPrompt?.isOpen && (
          <ClinicalCheckModal
            isOpen={!!clinicalPrompt?.isOpen}
            data={clinicalPrompt?.data}
            onClose={() => setClinicalPrompt(null)}
            onConfirm={(clinicalFields) => {
              const fn = clinicalPrompt?.execute;
              setClinicalPrompt(null);
              if (fn) fn(clinicalFields);
            }}
          />
        )}
        {!!rxPrompt?.isOpen && (
          <RxValidationModal
            isOpen={!!rxPrompt?.isOpen}
            data={rxPrompt?.data}
            onClose={() => setRxPrompt(null)}
            onConfirm={(rxFields) => {
              const fn = rxPrompt?.execute;
              setRxPrompt(null);
              if (fn) fn(rxFields);
            }}
          />
        )}
        {!!licencePinPrompt?.isOpen && (
          <ManagerPinModal
            isOpen={!!licencePinPrompt?.isOpen}
            message={licencePinPrompt?.message}
            onClose={() => setLicencePinPrompt(null)}
            onConfirm={(pinFields) => {
              const fn = licencePinPrompt?.execute;
              setLicencePinPrompt(null);
              if (fn) fn(pinFields);
            }}
          />
        )}
        {!!creditOverridePrompt?.isOpen && (
          <CreditOverrideModal
            isOpen={!!creditOverridePrompt?.isOpen}
            onClose={() => setCreditOverridePrompt(null)}
            onConfirm={(overrideCreds) => {
              const fn = creditOverridePrompt?.execute;
              setCreditOverridePrompt(null);
              if (fn) fn(overrideCreds);
            }}
            message={creditOverridePrompt?.message}
            creditLimit={creditOverridePrompt?.creditLimit}
            currentBalance={creditOverridePrompt?.currentBalance}
            excessAmount={creditOverridePrompt?.excessAmount}
            isHold={creditOverridePrompt?.isHold}
          />
        )}

        {/* Discount Limit Approval Override Modal */}
        {!!discountOverridePrompt?.isOpen && (
          <DiscountOverrideModal
            isOpen={!!discountOverridePrompt?.isOpen}
            onClose={() => setDiscountOverridePrompt(null)}
            onConfirm={(overrideCreds) => {
              const fn = discountOverridePrompt?.execute;
              setDiscountOverridePrompt(null);
              if (fn) fn(overrideCreds);
            }}
            message={discountOverridePrompt?.message}
            productName={discountOverridePrompt?.productName}
            maxDiscount={discountOverridePrompt?.maxDiscount}
            requestedDiscount={discountOverridePrompt?.requestedDiscount}
          />
        )}

        {/* Expired Stock Approval Override Modal */}
        {!!expiredOverridePrompt?.isOpen && (
          <ExpiredStockOverrideModal
            open={!!expiredOverridePrompt?.isOpen}
            onClose={() => setExpiredOverridePrompt(null)}
            data={expiredOverridePrompt?.data}
            onConfirmOverride={(overrideCreds) => {
              const fn = expiredOverridePrompt?.execute;
              setExpiredOverridePrompt(null);
              if (fn) fn(overrideCreds);
            }}
          />
        )}
      </Suspense>
    </>
  );
}

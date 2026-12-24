// resources/js/components/LoyaltyRedeem.jsx
// Shared loyalty-points redemption box for the Barcode POS and the retail /
// wholesale sale forms. Shows the selected customer's point balance (GET
// /api/loyalty/customers/:id), a redeem-points input and a Max button.
// Renders nothing unless loyalty is enabled in Settings.
//
// The parent owns the points value and the money maths: total_receive sent
// to the server stays money actually received, and the redeem value
// (points x loyalty_point_value) only reduces the amount still due. This
// component clamps the points to the redeemable maximum (balance, bill and
// loyalty_max_redeem_percent) whenever the customer or bill changes, and
// resets them when the customer changes.
import React, { useEffect, useRef, useState } from "react";
import axios from "axios";
import { IconGift as GiftIcon } from "@tabler/icons-react";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import {
  effectiveLoyaltyRedeemPoints,
  estimatedLoyaltyEarn,
  isWalkInCustomerName,
  loyaltyMaxRedeemPoints,
  loyaltyRedeemValue,
  parseLoyaltySettings,
} from "@/utils/loyalty.js";

const fmtRs = (v) =>
  `Rs. ${Number(v || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

export default function LoyaltyRedeem({
  customerId,
  customerName,
  billTotal = 0,
  points = 0,
  onChange,
  settings: settingsProp,
  compact = false,
}) {
  const { loyalty } = useSaleSystem();
  const settings = settingsProp
    ? parseLoyaltySettings(settingsProp)
    : loyalty;
  const [balance, setBalance] = useState(null); // null = not loaded yet
  const [balanceValue, setBalanceValue] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const prevCustomerRef = useRef(customerId);

  const isWalkIn = !customerId || isWalkInCustomerName(customerName);
  const numericPoints = Math.max(0, Math.floor(Number(points) || 0));
  const maxPoints =
    balance === null
      ? 0
      : loyaltyMaxRedeemPoints({ balance, billTotal, settings });
  const effectivePoints = effectiveLoyaltyRedeemPoints(numericPoints, {
    balance,
    billTotal,
    settings,
  });
  const redeemAmount = loyaltyRedeemValue(effectivePoints, settings);
  const earnEstimate = estimatedLoyaltyEarn(billTotal, settings);

  // New customer -> previous customer's redemption must never carry over.
  useEffect(() => {
    if (String(prevCustomerRef.current ?? "") !== String(customerId ?? "")) {
      prevCustomerRef.current = customerId;
      if (numericPoints > 0) onChange?.(0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerId]);

  // Fetch the balance for a named customer.
  useEffect(() => {
    if (!settings.enabled || isWalkIn) {
      setBalance(null);
      setBalanceValue(null);
      setLoadError(false);
      return;
    }
    let cancelled = false;
    setBalance(null);
    setLoadError(false);
    axios
      .get(`/api/loyalty/customers/${customerId}`)
      .then(({ data }) => {
        if (cancelled) return;
        setBalance(Math.max(0, Math.floor(Number(data?.balance) || 0)));
        setBalanceValue(
          data?.value !== undefined && data?.value !== null
            ? Number(data.value)
            : null
        );
      })
      .catch(() => {
        if (cancelled) return;
        setBalance(null);
        setLoadError(true);
        if (numericPoints > 0) onChange?.(0);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.enabled, isWalkIn, customerId]);

  // Keep points inside the redeemable maximum as the bill/balance moves.
  useEffect(() => {
    if (!settings.enabled || balance === null) return;
    if (numericPoints > maxPoints) onChange?.(maxPoints);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.enabled, balance, maxPoints, numericPoints]);

  if (!settings.enabled) return null;

  const boxClass = compact
    ? "rounded-lg border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/80 dark:bg-amber-950/30 px-2 py-1.5"
    : "rounded-xl border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/80 dark:bg-amber-950/30 px-3 py-2.5";

  if (isWalkIn) {
    return (
      <div className={boxClass} data-loyalty-redeem>
        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-800 dark:text-amber-200">
          <GiftIcon className="w-3.5 h-3.5 shrink-0" />
          <span>Loyalty points: select a named customer to earn / redeem.</span>
        </div>
      </div>
    );
  }

  const belowMin =
    numericPoints > 0 && numericPoints < settings.minRedeemPoints;

  return (
    <div className={boxClass} data-loyalty-redeem>
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-amber-800 dark:text-amber-200">
          <GiftIcon className="w-3.5 h-3.5 shrink-0" />
          Loyalty Points
        </span>
        <span className="text-[11px] font-semibold text-amber-900 dark:text-amber-100">
          {loadError
            ? "Balance unavailable"
            : balance === null
              ? "Loading balance…"
              : `${balance.toLocaleString()} pts (${fmtRs(
                  balanceValue ?? loyaltyRedeemValue(balance, settings)
                )})`}
        </span>
      </div>

      <div className="mt-1.5 flex items-center gap-1.5">
        <label
          htmlFor={`loyalty-redeem-${customerId}`}
          className="text-[11px] font-semibold text-amber-800 dark:text-amber-200 shrink-0"
        >
          Redeem
        </label>
        <input
          id={`loyalty-redeem-${customerId}`}
          type="number"
          inputMode="numeric"
          min="0"
          max={maxPoints || undefined}
          step="1"
          value={numericPoints || ""}
          placeholder="0"
          disabled={balance === null || maxPoints === 0}
          onChange={(e) => {
            const raw = Math.max(0, Math.floor(Number(e.target.value) || 0));
            onChange?.(Math.min(raw, maxPoints || raw));
          }}
          className="w-20 h-7 border border-amber-300 dark:border-amber-700 rounded-md px-2 text-right font-mono font-bold text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 disabled:opacity-50"
        />
        <button
          type="button"
          disabled={maxPoints === 0}
          onClick={() => onChange?.(maxPoints)}
          className="px-2 py-1 rounded-md text-[10px] font-bold bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-40 disabled:cursor-not-allowed"
          title={
            maxPoints > 0
              ? `Redeem the maximum ${maxPoints.toLocaleString()} points on this bill`
              : "Nothing redeemable on this bill"
          }
        >
          Max{maxPoints > 0 ? ` (${maxPoints.toLocaleString()})` : ""}
        </button>
        {redeemAmount > 0 && (
          <span className="ml-auto text-[11px] font-extrabold text-emerald-700 dark:text-emerald-300">
            − {fmtRs(redeemAmount)}
          </span>
        )}
      </div>

      <div className="mt-1 text-[10px] leading-snug text-amber-800/90 dark:text-amber-200/90">
        {loadError ? (
          <span>Could not load the point balance — redemption is off for this sale.</span>
        ) : belowMin ? (
          <span className="font-semibold text-red-600 dark:text-red-400">
            Minimum redemption is {settings.minRedeemPoints.toLocaleString()} points —{" "}
            {numericPoints.toLocaleString()} will not be redeemed.
          </span>
        ) : balance !== null && maxPoints === 0 ? (
          <span>
            Nothing redeemable on this bill
            {settings.minRedeemPoints > 0
              ? ` (minimum ${settings.minRedeemPoints.toLocaleString()} pts, max ${settings.maxRedeemPercent}% of bill)`
              : ""}
            .
          </span>
        ) : (
          <span>
            1 pt = {fmtRs(settings.pointValue)}
            {settings.maxRedeemPercent < 100
              ? ` · max ${settings.maxRedeemPercent}% of bill`
              : ""}
            {earnEstimate > 0 ? ` · this bill earns ≈ ${earnEstimate.toLocaleString()} pts` : ""}
          </span>
        )}
      </div>
    </div>
  );
}

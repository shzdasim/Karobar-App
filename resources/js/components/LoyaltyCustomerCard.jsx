// resources/js/components/LoyaltyCustomerCard.jsx
// Customer-page loyalty card: point balance + value, recent ledger history
// (GET /api/loyalty/customers/:id) and a staff-send WhatsApp button that
// opens WhatsApp prefilled with the Settings template — nothing is sent
// automatically. Renders nothing unless loyalty is enabled.
import React, { useEffect, useState } from "react";
import axios from "axios";
import { IconGift as GiftIcon } from "@tabler/icons-react";
import { GlassCard } from "@/components/Glass.jsx";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import {
  fillLoyaltyTemplate,
  loyaltyRedeemValue,
  loyaltyWhatsAppLink,
  parseLoyaltySettings,
} from "@/utils/loyalty.js";

const fmtRs = (v) =>
  `Rs. ${Number(v || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const fmtDate = (v) => {
  if (!v) return "—";
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(v);
};

const entryLabel = (row) => {
  const raw = row?.type || row?.entry_type || row?.kind || "";
  const map = {
    earn: "Earned",
    earned: "Earned",
    redeem: "Redeemed",
    redeemed: "Redeemed",
    expire: "Expired",
    expired: "Expired",
    adjust: "Adjustment",
    adjustment: "Adjustment",
    reversal: "Reversed",
    reverse: "Reversed",
  };
  return (
    map[String(raw).toLowerCase()] ||
    (raw
      ? String(raw).replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
      : "Points")
  );
};

const entryPoints = (row) => {
  const v = row?.points ?? row?.points_delta ?? row?.amount ?? 0;
  return Number(v) || 0;
};

export default function LoyaltyCustomerCard({ customer }) {
  const { loyalty } = useSaleSystem();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  const customerId = customer?.id;

  useEffect(() => {
    if (!loyalty.enabled || !customerId) return;
    let cancelled = false;
    setLoading(true);
    setError(false);
    axios
      .get(`/api/loyalty/customers/${customerId}`)
      .then((res) => {
        if (!cancelled) setData(res.data || null);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [loyalty.enabled, customerId]);

  if (!loyalty.enabled || !customer) return null;

  const settings = data?.settings
    ? parseLoyaltySettings(data.settings)
    : loyalty;
  const balance = Math.max(0, Math.floor(Number(data?.balance) || 0));
  const value =
    data?.value !== undefined && data?.value !== null
      ? Number(data.value)
      : loyaltyRedeemValue(balance, settings);
  const ledger = Array.isArray(data?.ledger) ? data.ledger : [];
  const phone = customer.phone || data?.customer?.phone || "";
  const message = fillLoyaltyTemplate(settings.whatsappTemplate, {
    name: customer.name || data?.customer?.name || "",
    balance,
    value,
  });
  const waLink = phone ? loyaltyWhatsAppLink(phone, message) : null;

  return (
    <GlassCard className="p-5 space-y-3" data-loyalty-customer-card>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/70 dark:border-slate-700 pb-2.5">
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
          <GiftIcon className="w-4 h-4 text-amber-500" />
          <span>Loyalty Points</span>
        </h2>
        {waLink && !loading && !error && (
          <a
            href={waLink}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white transition-colors"
            title="Opens WhatsApp with the loyalty message prefilled — you press send"
          >
            Send points on WhatsApp
          </a>
        )}
      </div>

      {loading ? (
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Loading loyalty balance…
        </p>
      ) : error ? (
        <p className="text-xs text-red-600 dark:text-red-400">
          Could not load loyalty points for this customer.
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
            <div>
              <span className="text-2xl font-black text-amber-600 dark:text-amber-400">
                {balance.toLocaleString()}
              </span>{" "}
              <span className="text-xs font-bold text-slate-500 dark:text-slate-400">
                points
              </span>
            </div>
            <div className="text-sm font-bold text-slate-800 dark:text-slate-200">
              Worth {fmtRs(value)}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              1 pt = {fmtRs(settings.pointValue)}
              {settings.minRedeemPoints > 0
                ? ` · minimum redeem ${settings.minRedeemPoints.toLocaleString()} pts`
                : ""}
              {settings.expiryMonths > 0
                ? ` · points expire after ${settings.expiryMonths} months`
                : ""}
            </div>
          </div>

          {ledger.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              No loyalty history yet — points appear here after this
              customer&apos;s first sale.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-slate-500 dark:text-slate-400 border-b border-slate-200/70 dark:border-slate-700">
                    <th className="py-1.5 pr-3 font-semibold">Date</th>
                    <th className="py-1.5 pr-3 font-semibold">Type</th>
                    <th className="py-1.5 pr-3 font-semibold text-right">Points</th>
                    <th className="py-1.5 pr-3 font-semibold text-right">Balance</th>
                    <th className="py-1.5 font-semibold">Note</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.slice(0, 20).map((row, i) => {
                    const pts = entryPoints(row);
                    return (
                      <tr
                        key={row?.id ?? i}
                        className="border-b border-slate-100 dark:border-slate-800 text-slate-700 dark:text-slate-300"
                      >
                        <td className="py-1.5 pr-3 whitespace-nowrap">
                          {fmtDate(row?.created_at || row?.date)}
                        </td>
                        <td className="py-1.5 pr-3 font-semibold">
                          {entryLabel(row)}
                          {row?.expires_at ? (
                            <span className="block text-[10px] font-normal text-slate-400">
                              expires {fmtDate(row.expires_at)}
                            </span>
                          ) : null}
                        </td>
                        <td
                          className={`py-1.5 pr-3 text-right font-mono font-bold ${
                            pts < 0
                              ? "text-red-600 dark:text-red-400"
                              : "text-emerald-600 dark:text-emerald-400"
                          }`}
                        >
                          {pts > 0 ? "+" : ""}
                          {pts.toLocaleString()}
                        </td>
                        <td className="py-1.5 pr-3 text-right font-mono">
                          {row?.balance_after !== undefined &&
                          row?.balance_after !== null
                            ? Number(row.balance_after).toLocaleString()
                            : "—"}
                        </td>
                        <td className="py-1.5">
                          {row?.sale_posted_number ||
                            row?.reason ||
                            row?.note ||
                            row?.description ||
                            (row?.sale_invoice_id
                              ? `Invoice #${row.sale_invoice_id}`
                              : row?.invoice_id
                                ? `Invoice #${row.invoice_id}`
                                : "—")}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {ledger.length > 20 && (
                <p className="mt-1 text-[11px] text-slate-400">
                  Showing latest 20 of {ledger.length} entries.
                </p>
              )}
            </div>
          )}
        </>
      )}
    </GlassCard>
  );
}

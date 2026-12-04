import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import toast from "react-hot-toast";
import axios from "axios";
import SaleInvoiceWholesaleForm from "./SaleInvoiceWholesaleForm.jsx";
import { usePermissions } from "@/api/usePermissions.js";

export default function CreateSaleInvoiceWholesale() {
  const navigate = useNavigate();

  // permissions
  const { loading: permsLoading, canFor } = usePermissions();
  const can = useMemo(
    () => (typeof canFor === "function" ? canFor("sale-invoice") : {
      view:false, create:false, update:false, delete:false, import:false, export:false
    }),
    [canFor]
  );

  const onSubmit = async (payload) => {
    if (!can.create) {
      toast.error("You don't have permission to create sale invoices.");
      return;
    }
    try {
      const { data } = await axios.post("/api/sale-invoices", payload);
      // SQ4-BUG-01: a concurrent identical submit is deduped server-side
      // (already_posted) — say so plainly and show the invoice that actually
      // exists, instead of a success toast for a sale that was never created.
      const isDuplicate =
        data?.already_posted === true || /already created/i.test(String(data?.message || ""));
      if (isDuplicate) {
        toast.error(
          `This identical sale was already created as ${data?.posted_number || `#${data?.id}`} — no new sale was created.`,
          { duration: 6000 }
        );
        if (data?.id) navigate(`/sale-invoices/${data.id}`);
        return data;
      }
      toast.success("Wholesale sale invoice created");
      navigate("/sale-invoices");
      return data;
    } catch (e) {
      const msg = e?.response?.data?.message || "Create failed";
      toast.error(msg);
    }
  };

  if (permsLoading) return <div className="p-6">Loading…</div>;
  if (!can.create) return <div className="p-6 text-sm text-gray-700">You don't have permission to create sale invoices.</div>;

  return (
    <div className="sale-entry-page">
      <SaleInvoiceWholesaleForm
        onSubmit={onSubmit}
        onSuccess={(data, savedId) => {
          const targetId = savedId || data?.id;
          if (targetId) navigate(`/wholesale-invoices/${targetId}`);
          else navigate("/wholesale-invoices");
        }}
      />
    </div>
  );
}


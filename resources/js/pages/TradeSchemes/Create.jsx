// resources/js/pages/TradeSchemes/Create.jsx
// Create a trade scheme. Mirrors the .NET TradeSchemes/Create.jsx.
import React, { useEffect, useMemo, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { useNavigate } from "react-router-dom";
import TradeSchemeForm from "./TradeSchemeForm.jsx";
import { usePermissions } from "@/api/usePermissions.js";

export default function CreateTradeScheme() {
  const navigate = useNavigate();
  const [saving, setSaving] = useState(false);
  const { loading: permsLoading, canFor } = usePermissions();
  const can = useMemo(
    () =>
      typeof canFor === "function"
        ? canFor("trade-scheme")
        : { view: false, create: false, update: false, delete: false },
    [canFor]
  );

  useEffect(() => {
    document.title = "Create Trade Scheme - Karobar App";
  }, []);

  const handleCreate = async (payload) => {
    if (!can.create) {
      toast.error("You don't have permission to create trade schemes.");
      return;
    }
    try {
      setSaving(true);
      const { data } = await axios.post("/api/trade-schemes", payload);
      toast.success(data?.message || "Trade scheme created successfully");
      navigate("/trade-schemes");
    } catch (err) {
      const errors = err?.response?.data?.errors;
      const msg =
        err?.response?.data?.message ||
        (errors && Object.values(errors).flat()[0]) ||
        "Failed to create trade scheme";
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  if (permsLoading) return <div className="p-6">Loading…</div>;
  if (!can.create) {
    return (
      <div className="p-6 text-sm text-gray-700 dark:text-slate-300">
        You don&apos;t have permission to create trade schemes.
      </div>
    );
  }

  return <TradeSchemeForm onSubmit={handleCreate} saving={saving} isEdit={false} />;
}

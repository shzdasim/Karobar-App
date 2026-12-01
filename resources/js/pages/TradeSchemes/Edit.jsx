// resources/js/pages/TradeSchemes/Edit.jsx
// Edit a trade scheme. Mirrors the .NET TradeSchemes/Edit.jsx.
import React, { useEffect, useMemo, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { useNavigate, useParams } from "react-router-dom";
import TradeSchemeForm from "./TradeSchemeForm.jsx";
import { usePermissions } from "@/api/usePermissions.js";

export default function EditTradeScheme() {
  const navigate = useNavigate();
  const { id } = useParams();
  const [scheme, setScheme] = useState(null);
  const [loading, setLoading] = useState(true);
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
    document.title = "Edit Trade Scheme - Karobar App";
    let cancelled = false;
    (async () => {
      try {
        const { data } = await axios.get(`/api/trade-schemes/${id}`);
        if (!cancelled) setScheme(data?.scheme || data);
      } catch {
        if (!cancelled) toast.error("Failed to load trade scheme.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id]);

  const handleUpdate = async (payload) => {
    if (!can.update) {
      toast.error("You don't have permission to update trade schemes.");
      return;
    }
    try {
      setSaving(true);
      const { data } = await axios.put(`/api/trade-schemes/${id}`, payload);
      toast.success(data?.message || "Trade scheme updated successfully");
      navigate("/trade-schemes");
    } catch (err) {
      const errors = err?.response?.data?.errors;
      const msg =
        err?.response?.data?.message ||
        (errors && Object.values(errors).flat()[0]) ||
        "Failed to update trade scheme";
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  if (permsLoading || loading) return <div className="p-6">Loading…</div>;
  if (!can.update) {
    return (
      <div className="p-6 text-sm text-gray-700 dark:text-slate-300">
        You don&apos;t have permission to edit trade schemes.
      </div>
    );
  }
  if (!scheme) {
    return (
      <div className="p-6 text-sm text-gray-700 dark:text-slate-300">
        Trade scheme not found.
      </div>
    );
  }

  return <TradeSchemeForm initialData={scheme} onSubmit={handleUpdate} saving={saving} isEdit />;
}

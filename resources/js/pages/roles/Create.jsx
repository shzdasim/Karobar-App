import { useState } from "react";
import { createRole } from "@/api/roles";
import { useNavigate } from "react-router-dom";
import toast from "react-hot-toast";
import { usePermissions } from "@/api/usePermissions.js";
import RoleForm from "./RoleForm.jsx";

export default function CreateRole() {
  const nav = useNavigate();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const { loading: permsLoading, canFor } = usePermissions();
  const can = canFor("role");

  const onSubmit = async (payload) => {
    setSubmitting(true);
    setError(null);
    try {
      await createRole(payload);
      nav("/roles");
    } catch (e) {
      const data = e?.response?.data;
      const fieldErrors = data?.errors || {};
      const firstField = Object.keys(fieldErrors)[0];
      const message =
        (firstField && fieldErrors[firstField]?.[0]) ||
        data?.message ||
        "Failed to save role.";
      setError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  };

  if (permsLoading) return null;

  if (!can.create) {
    return (
      <div className="p-6 text-sm text-rose-600">
        You do not have permission to create roles.
      </div>
    );
  }

  return <RoleForm onSubmit={onSubmit} submitting={submitting} serverError={error} />;
}

// src/pages/roles/Edit.jsx
import { useEffect, useState } from "react";
import { getRole, updateRole } from "@/api/roles";
import { useNavigate, useParams } from "react-router-dom";
import toast from "react-hot-toast";
import { usePermissions } from "@/api/usePermissions.js";
import RoleForm from "./RoleForm.jsx";

export default function EditRole() {
  const { id } = useParams();
  const nav = useNavigate();
  const [initial, setInitial] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [reloadTick, setReloadTick] = useState(0);
  const { loading: permsLoading, canFor } = usePermissions();
  const can = canFor("role");

  useEffect(() => {
    if (permsLoading || !(can.update || can.syncPerms)) return;
    let alive = true;
    (async () => {
      try {
        const { data } = await getRole(id);
        // Expecting { id, name, permissions: ["perm.a","perm.b", ...] }
        if (alive) setInitial(data);
      } catch (e) {
        if (alive) setLoadError(e?.response?.data?.message || "Could not load this role.");
      }
    })();
    return () => { alive = false; };
  }, [id, permsLoading, can.update, can.syncPerms, reloadTick]);

  const onSubmit = async (payload) => {
    setSubmitting(true);
    setError(null);
    try {
      await updateRole(id, payload);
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

  if (permsLoading) return <div className="p-6 text-sm">Checking permissions…</div>;

  if (!(can.update || can.syncPerms)) {
    return (
      <div className="p-6 text-sm text-rose-600">
        You do not have permission to edit roles.
      </div>
    );
  }

  // Don’t render until we have the current role
  if (!initial) {
    return (
      <div className="p-6 text-sm">
        {loadError ? (
          <>
            <p className="text-rose-600">{loadError}</p>
            <button type="button" onClick={() => setReloadTick((t) => t + 1)}>Retry</button>
          </>
        ) : "Loading role…"}
      </div>
    );
  }

  // key={id} guarantees the form resets if you switch between roles
  return <RoleForm key={id} initial={initial} onSubmit={onSubmit} submitting={submitting} serverError={error} />;
}

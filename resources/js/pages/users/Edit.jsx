import { useEffect, useState } from "react";
import { getUser, updateUser } from "@/api/users";
import { useNavigate, useParams } from "react-router-dom";
import { usePermissions } from "@/api/usePermissions.js";
import UserForm from "./UserForm.jsx";
import toast from "react-hot-toast";

export default function EditUser() {
  const { id } = useParams();
  const nav = useNavigate();
  const [initial, setInitial] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [reloadTick, setReloadTick] = useState(0);
  const { loading: permsLoading, canFor } = usePermissions();
  const can = canFor("user");

  useEffect(() => {
    if (permsLoading || !can.update) return;
    (async () => {
      try {
        setLoadError(null);
        const { data } = await getUser(id);
        setInitial(data);
      } catch (e) {
        setLoadError(e?.response?.data?.message || "Could not load this user.");
      }
    })();
  }, [id, permsLoading, can.update, reloadTick]);

  const onSubmit = async (payload) => {
    setSubmitting(true);
    try {
      await updateUser(id, payload);
      nav("/users");
    } catch (e) {
      const errs = e?.response?.data?.errors || {};
      const first = Object.values(errs)[0]?.[0];
      toast.error(first || e?.response?.data?.message || "Could not save user.");
    } finally {
      setSubmitting(false);
    }
  };

  if (permsLoading) {
    return (
      <div className="people-form-page">
        <p className="people-hint">Checking permissions…</p>
      </div>
    );
  }

  if (!can.update) {
    return (
      <div className="p-6 text-sm text-rose-600">
        You do not have permission to edit users.
      </div>
    );
  }

  if (!initial) {
    return (
      <div className="people-form-page">
        {loadError ? (
          <>
            <p className="people-hint text-rose-600">{loadError}</p>
            <button type="button" onClick={() => setReloadTick((t) => t + 1)}>Retry</button>
          </>
        ) : (
          <p className="people-hint">Loading user…</p>
        )}
      </div>
    );
  }

  return <UserForm onSubmit={onSubmit} initial={initial} submitting={submitting} />;
}

// Edit Doctor (RMP) — mirrors native-win/resources/js/pages/Doctors/Edit.jsx
// and the Node Brands Edit page (permission gate + PageSkeleton).
import React, { useEffect, useMemo, useState } from "react";
import axios from "axios";
import { usePageTitle } from "@/utils/usePageTitle.js";
import toast from "react-hot-toast";
import { Link, useNavigate, useParams } from "react-router-dom";
import { IconArrowLeft as ArrowLeftIcon, IconPencil as PencilSquareIcon, IconId as IdentificationIcon } from "@tabler/icons-react";
import DoctorForm from "./DoctorForm.jsx";
import { usePermissions } from "@/api/usePermissions.js";
import PageSkeleton from "@/components/PageSkeleton.jsx";

export default function EditDoctor() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [doctor, setDoctor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [fetchErr, setFetchErr] = useState(null);

  const { loading: permsLoading, canFor } = usePermissions();
  const can = useMemo(
    () =>
      typeof canFor === "function"
        ? canFor("doctor")
        : { view: false, create: false, update: false, delete: false },
    [canFor]
  );

  usePageTitle("Edit Doctor - Karobar App");

  useEffect(() => {
    if (permsLoading || !can.view) return;
    (async () => {
      try {
        setLoading(true);
        const { data } = await axios.get(`/api/doctors/${id}`);
        setDoctor(data);
        setFetchErr(null);
      } catch (err) {
        if (err?.response?.status === 404) setFetchErr("Doctor not found.");
        else setFetchErr("Failed to load doctor details.");
      } finally {
        setLoading(false);
      }
    })();
  }, [id, permsLoading, can.view]);

  const handleUpdate = async (payload) => {
    if (!can.update) {
      toast.error("You don't have permission to update doctors.");
      return;
    }
    if (!(payload.name || "").trim()) {
      toast.error("Doctor name is required.");
      return;
    }
    try {
      setSaving(true);
      await axios.put(`/api/doctors/${id}`, payload);
      toast.success("Doctor updated");
      navigate("/doctors");
    } catch (err) {
      const msg =
        err?.response?.data?.message ||
        err?.response?.data?.errors?.name?.[0] ||
        "Failed to update doctor";
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  };

  if (permsLoading || loading) return <PageSkeleton />;
  if (!can.view) {
    return (
      <div className="p-6 text-sm text-gray-700">
        You don&apos;t have permission to view doctors.
      </div>
    );
  }
  if (fetchErr) return <div className="p-6 text-red-600">{fetchErr}</div>;

  return (
    <div className="product-form-page space-y-4">
      <div className="products-panel">
        <div className="products-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="products-identity-icon">
              <IdentificationIcon className="w-6 h-6" />
            </div>
            <div className="min-w-0">
              <h1 className="products-title">Edit Doctor — {doctor?.name}</h1>
              <p className="products-subtitle">
                Update prescribing doctor details, PM&amp;DC Reg # &amp; hospital/clinic
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <Link to="/doctors" className="products-action theme-btn-secondary">
              <ArrowLeftIcon className="w-3.5 h-3.5" />
              <span>Back to Doctors</span>
            </Link>

            <button
              type="submit"
              form="doctor-form"
              disabled={saving}
              className="products-action products-action-primary theme-btn-primary"
            >
              <PencilSquareIcon className="w-4 h-4" />
              <span>{saving ? "Updating..." : "Update Doctor (Ctrl+S)"}</span>
            </button>
          </div>
        </div>
      </div>

      <DoctorForm
        initialData={doctor}
        onSubmit={handleUpdate}
        onCancel={() => navigate("/doctors")}
        saving={saving}
        isEdit={true}
        submitLabel="Update Doctor"
      />
    </div>
  );
}

// Doctors routes — mirrors the .NET Windows app DoctorController
// (native-win/src/Karobar.Api/Controllers/DoctorController.cs).
// Prescribing-doctor (RMP) directory used by the sale-invoice doctor picker.
//
// Endpoints (all under /api/doctors, auth + doctor.* permissions):
//   GET    /search?q=        quick lookup, plain array (active doctors first)
//   GET    /export           CSV export
//   GET    /                 paginated list + ?q= search
//   POST   /                 create (name required)
//   GET    /:id              show
//   PUT    /:id              update
//   DELETE /:id              destroy
//
// DB column is `hospital_clinic` (same as .NET); every row also carries a
// `hospital` alias so pickers can use `doctor.hospital` directly.
// NOTE: the Node sale_invoices table has no doctor_id column (only
// doctor_name), so there is no prescriptions_count here. If the optional
// sale_invoices doctor-columns migration is ever applied (see report),
// add `doctors.*` + prescriptions_count subquery to indexSelect and a
// deleteGuard/null-out step on destroy.
const express = require('express');
const { makeCrud } = require('../crud');
const { authMiddleware } = require('../auth');

const router = express.Router();
router.use(authMiddleware);

const DOCTOR_FIELDS = [
  'name',
  'pmdc_number',
  'hospital_clinic',
  'specialization',
  'phone',
  'address',
  'is_active',
];

const crud = makeCrud({
  table: 'doctors',
  perm: 'doctor',
  searchCols: ['name', 'pmdc_number', 'hospital_clinic', 'specialization', 'phone'],
  searchSelect:
    'id, name, pmdc_number, hospital_clinic, hospital_clinic AS hospital, ' +
    'specialization, phone, address, is_active',
  indexSelect:
    'doctors.id, doctors.name, doctors.pmdc_number, doctors.hospital_clinic, ' +
    'doctors.hospital_clinic AS hospital, doctors.specialization, doctors.phone, ' +
    'doctors.address, doctors.is_active, doctors.created_at, doctors.updated_at',
  indexOrder: 'name',
  storeFields: DOCTOR_FIELDS,
  updateFields: DOCTOR_FIELDS,
  exportHeaders: ['name', 'pmdc_number', 'hospital_clinic', 'specialization', 'phone', 'address', 'is_active'],
  exportRow: (d) => [
    d.name,
    d.pmdc_number,
    d.hospital_clinic,
    d.specialization,
    d.phone,
    d.address,
    d.is_active ? 1 : 0,
  ],
  // Mirror .NET Store(): name is required; the factory answers 422 when a
  // hook returns false, so the message stays the generic one — the frontend
  // also validates name before submitting.
  beforeStore: async (b, data) => {
    if (!data.name || !String(data.name).trim()) return false;
    return { ...data, name: String(data.name).trim(), is_active: data.is_active === undefined ? 1 : (data.is_active ? 1 : 0) };
  },
  beforeUpdate: async (b, data, existing) => {
    if (data.name !== undefined && !String(data.name).trim()) return false;
    if (data.name !== undefined) data.name = String(data.name).trim();
    if (data.is_active !== undefined) data.is_active = data.is_active ? 1 : 0;
    return data;
  },
  showExtra: async (row) => ({ ...row, hospital: row.hospital_clinic ?? null }),
});

router.use(crud);
module.exports = router;

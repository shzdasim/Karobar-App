import React, { useState } from 'react';

// Server-side Rx validation prompt (gap #3). Shown when the API 422s with
// requires_rx_override: the cashier can fill the missing doctor / patient
// / prescription number and retry cleanly, or a manager can override with
// a reason + PIN / supervisor password (audited server-side).
export default function RxValidationModal({ isOpen, onClose, onConfirm, data }) {
  const [doctorName, setDoctorName] = useState('');
  const [patientName, setPatientName] = useState('');
  const [prescriptionNo, setPrescriptionNo] = useState('');
  const [reason, setReason] = useState('');
  const [pin, setPin] = useState('');
  const [supervisorPassword, setSupervisorPassword] = useState('');

  if (!isOpen) return null;
  const products = data?.rx_products || [];
  const missing = data?.missing_fields || [];
  const inputCls = 'w-full px-3 py-1.5 text-xs rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-rose-500';

  const retryWithDetails = () => onConfirm({
    ...(doctorName.trim() ? { doctor_name: doctorName.trim() } : {}),
    ...(patientName.trim() ? { patient_name: patientName.trim() } : {}),
    ...(prescriptionNo.trim() ? { prescription_no: prescriptionNo.trim() } : {}),
  });
  const retryWithOverride = () => onConfirm({
    ...(doctorName.trim() ? { doctor_name: doctorName.trim() } : {}),
    ...(patientName.trim() ? { patient_name: patientName.trim() } : {}),
    ...(prescriptionNo.trim() ? { prescription_no: prescriptionNo.trim() } : {}),
    rx_override: true,
    rx_override_reason: reason.trim(),
    ...(pin.trim() ? { rx_override_pin: pin.trim() } : {}),
    ...(supervisorPassword ? { supervisor_password: supervisorPassword } : {}),
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="Prescription details required">
      <div className="bg-white dark:bg-slate-800 rounded-xl shadow-2xl border border-rose-400 max-w-md w-full p-5 space-y-4 max-h-[90vh] overflow-y-auto">
        <div>
          <h3 className="text-base font-bold text-gray-900 dark:text-white">
            Prescription Details Required
          </h3>
          <p className="text-xs text-gray-600 dark:text-gray-300 mt-1 leading-relaxed">
            {data?.message || 'This sale contains prescription products.'}
          </p>
          {products.length > 0 && (
            <ul className="mt-2 space-y-1">
              {products.map((p) => (
                <li key={p.id} className="text-xs font-medium text-gray-800 dark:text-gray-100">
                  {p.name}
                  {p.controlled && (
                    <span className="ml-2 px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-900/60 text-rose-700 dark:text-rose-300 text-[10px] font-bold">CONTROLLED</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-2">
          {missing.includes('doctor_name') && (
            <div>
              <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Doctor Name</label>
              <input value={doctorName} onChange={(e) => setDoctorName(e.target.value)} placeholder="Prescribing doctor" className={inputCls} autoFocus />
            </div>
          )}
          {missing.includes('patient_name') && (
            <div>
              <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Patient Name</label>
              <input value={patientName} onChange={(e) => setPatientName(e.target.value)} placeholder="Patient name" className={inputCls} />
            </div>
          )}
          {missing.includes('prescription') && (
            <div>
              <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">Prescription Number</label>
              <input value={prescriptionNo} onChange={(e) => setPrescriptionNo(e.target.value)} placeholder="Or upload the prescription on the invoice page" className={inputCls} />
            </div>
          )}
          <button type="button" onClick={retryWithDetails} className="w-full px-4 py-2 text-xs font-semibold rounded-lg bg-rose-600 hover:bg-rose-700 text-white shadow-sm transition-colors">
            Save With These Details
          </button>
        </div>

        <div className="border-t border-gray-200 dark:border-slate-600 pt-3 space-y-2">
          <p className="text-[11px] font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">Manager Override</p>
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Override reason (required)" className={inputCls} />
          <div className="grid grid-cols-2 gap-2">
            <input value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))} placeholder="Manager PIN" inputMode="numeric" className={inputCls} />
            <input type="password" value={supervisorPassword} onChange={(e) => setSupervisorPassword(e.target.value)} placeholder="Supervisor password" className={inputCls} />
          </div>
          <button
            type="button"
            onClick={retryWithOverride}
            disabled={reason.trim().length < 3}
            className="w-full px-4 py-2 text-xs font-semibold rounded-lg border border-rose-300 dark:border-rose-700 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-900/40 disabled:opacity-50 transition-colors"
          >
            Override &amp; Proceed (Audited)
          </button>
        </div>

        <div className="flex justify-end">
          <button type="button" onClick={onClose} className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-gray-300 dark:border-slate-600 hover:bg-gray-100 dark:hover:bg-slate-700 text-gray-700 dark:text-gray-200 transition-colors">
            Cancel Sale
          </button>
        </div>
      </div>
    </div>
  );
}

import React, { useState } from 'react';
import {
  buildClinicalOverrideFields,
  clinicalSeverityMeta,
  normalizeClinicalFindings,
} from '@/utils/clinicalChecks.js';

// Clinical checks prompt (gap #6). Two uses:
//  - Enforce mode: the API 422'd with requires_clinical_override. Nothing
//    was sold. A manager can override with a reason + PIN / supervisor
//    password (audited server-side); the caller retries the same payload
//    with the clinical_override* fields.
//  - Warn mode (warningOnly): the sale already completed; findings are
//    shown for review and simply acknowledged.
// Findings always render with a clear severity badge — never colour alone.
export default function ClinicalCheckModal({
  isOpen,
  onClose,
  onConfirm,
  data,
  warningOnly = false,
}) {
  const [reason, setReason] = useState('');
  const [pin, setPin] = useState('');
  const [supervisorPassword, setSupervisorPassword] = useState('');

  if (!isOpen) return null;

  const findings = normalizeClinicalFindings(data);
  const message =
    data?.message ||
    data?.clinical_warning?.message ||
    (warningOnly
      ? 'Clinical check warning — review before handing over the medicines.'
      : 'This sale was blocked by a clinical check.');
  const inputCls =
    'w-full px-3 py-1.5 text-xs rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-500';
  const canOverride =
    reason.trim().length >= 3 && (pin.trim().length >= 4 || supervisorPassword.length > 0);

  const retryWithOverride = () =>
    onConfirm?.(
      buildClinicalOverrideFields({ reason, pin, supervisorPassword })
    );

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-label={warningOnly ? 'Clinical check warning' : 'Clinical check blocked this sale'}
    >
      <div className="bg-white dark:bg-slate-800 rounded-xl shadow-2xl border border-red-400 max-w-lg w-full p-5 space-y-4 max-h-[90vh] overflow-y-auto">
        <div>
          <h3 className="text-base font-bold text-gray-900 dark:text-white">
            {warningOnly ? 'Clinical Check Warning' : 'Clinical Check — Sale Blocked'}
          </h3>
          <p className="text-xs text-gray-600 dark:text-gray-300 mt-1 leading-relaxed">
            {message}
          </p>
          {!warningOnly && (
            <p className="text-xs font-semibold text-red-700 dark:text-red-300 mt-1">
              Nothing has been sold yet. Remove the item(s), or get a manager
              override below.
            </p>
          )}
        </div>

        {findings.length > 0 ? (
          <ul className="space-y-2" aria-label="Clinical findings">
            {findings.map((finding) => {
              const meta = clinicalSeverityMeta(finding.severity);
              return (
                <li
                  key={finding.id}
                  className={`rounded-lg border p-3 ${meta.rowClass}`}
                >
                  <div className="flex items-start gap-2">
                    <span
                      className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-extrabold tracking-wide ${meta.badgeClass}`}
                    >
                      {meta.label}
                    </span>
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-gray-900 dark:text-gray-50 leading-relaxed">
                        {finding.title}
                      </div>
                      {finding.detail && (
                        <div className="text-[11px] text-gray-600 dark:text-gray-300 mt-0.5 leading-relaxed">
                          {finding.detail}
                        </div>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="text-xs text-gray-500 dark:text-gray-400">
            The server did not list individual findings — treat the message
            above as the finding and review the items with the patient.
          </p>
        )}

        <p className="text-[11px] text-gray-500 dark:text-gray-400 leading-relaxed">
          Limited coverage: checks only use the interaction rules, drug
          classes and allergy profiles entered in this app. No warning does
          not mean a combination is safe.
        </p>

        {warningOnly ? (
          <div className="flex justify-end">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold rounded-lg bg-red-600 hover:bg-red-700 text-white shadow-sm transition-colors"
            >
              I Have Reviewed This
            </button>
          </div>
        ) : (
          <>
            <div className="border-t border-gray-200 dark:border-slate-600 pt-3 space-y-2">
              <p className="text-[11px] font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">
                Manager Override
              </p>
              <input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Override reason (required)"
                className={inputCls}
                autoFocus
              />
              <div className="grid grid-cols-2 gap-2">
                <input
                  value={pin}
                  onChange={(e) =>
                    setPin(e.target.value.replace(/\D/g, '').slice(0, 8))
                  }
                  placeholder="Manager PIN"
                  inputMode="numeric"
                  autoComplete="off"
                  className={inputCls}
                />
                <input
                  type="password"
                  value={supervisorPassword}
                  onChange={(e) => setSupervisorPassword(e.target.value)}
                  placeholder="Supervisor password"
                  autoComplete="off"
                  className={inputCls}
                />
              </div>
              <p className="text-[11px] text-gray-500 dark:text-gray-400">
                Reason plus a manager PIN or supervisor password. The
                override is recorded for audit.
              </p>
              <button
                type="button"
                onClick={retryWithOverride}
                disabled={!canOverride}
                className="w-full px-4 py-2 text-xs font-semibold rounded-lg bg-red-600 hover:bg-red-700 text-white shadow-sm disabled:opacity-50 transition-colors"
              >
                Override &amp; Proceed (Audited)
              </button>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-gray-300 dark:border-slate-600 hover:bg-gray-100 dark:hover:bg-slate-700 text-gray-700 dark:text-gray-200 transition-colors"
              >
                Cancel Sale
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

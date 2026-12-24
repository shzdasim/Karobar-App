// HR "Attendance" tab — split out of HrPayrollCenter (Perf Batch 5) so
// opening HR parses only the active tab. JSX moved verbatim; shell
// state/handlers arrive via the ctx prop, wording unchanged.
import { IconCircleCheck as CheckCircleIcon } from "@tabler/icons-react";
import ModernDatePicker from "@/components/ModernDatePicker.jsx";
import { ATTENDANCE_STATUSES } from "./hrShared.js";

export default function HrAttendanceTab({ ctx }) {
  const { attendanceDate, attendanceSheet, btnPrimary, handleMarkAllPresent, handleSaveBulkAttendance, loadingAttendance, savingAttendance, setAttendanceDate, updateAttendanceRow } = ctx;
  return (
<div role="tabpanel" id="hr-panel-attendance" aria-labelledby="hr-tab-attendance" className="bg-white dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700/80 rounded-2xl p-4 shadow-xs space-y-4">
          <p className="text-sm text-slate-700 dark:text-slate-200">Mark who came today: Present, Late, Half Day or Absent. Then press <strong>Save Attendance</strong>.</p>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3 flex-wrap">
              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-400 mb-0.5">
                  Date
                </label>
                <ModernDatePicker size="h9" value={attendanceDate} onChange={setAttendanceDate} />
              </div>

              <button
                type="button"
                onClick={handleMarkAllPresent}
                className="mt-4 px-3 py-2 rounded-xl text-xs font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 cursor-pointer"
              >
                ✓ Mark Everyone Present
              </button>
            </div>

            <button
              type="button"
              disabled={savingAttendance}
              onClick={handleSaveBulkAttendance}
              className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-xl theme-btn-primary cursor-pointer disabled:opacity-50 ${btnPrimary.className}`}
              style={btnPrimary.style}
            >
              <CheckCircleIcon className="w-4 h-4" />
              <span>
                {savingAttendance ? "Saving..." : `Save Attendance (${attendanceDate})`}
              </span>
            </button>
          </div>

          {/* Mobile Attendance Card List (< md) */}
          <div className="md:hidden space-y-2.5">
            {loadingAttendance ? (
              <div className="py-8 text-center text-xs text-slate-400">
                Loading attendance...
              </div>
            ) : attendanceSheet.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-400">
                No working employees found. Add employees in the Employees tab first.
              </div>
            ) : (
              attendanceSheet.map((row) => (
                <div
                  key={row.employee_id}
                  className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-900/50 space-y-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-bold text-xs text-slate-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                        <span className="truncate">{row.employee_name}</span>
                        {row.is_marked && (
                          <span className="px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-emerald-500/15 text-emerald-600">
                            Saved
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-slate-500 truncate">
                        {row.designation} • {row.shift_name} ({row.shift_start}–{row.shift_end})
                      </div>
                    </div>
                  </div>

                  {/* 1-Click Status Pills */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {ATTENDANCE_STATUSES.map((st) => {
                      const active = row.status === st.value;
                      return (
                        <button
                          key={st.value}
                          type="button"
                          onClick={() => updateAttendanceRow(row.employee_id, "status", st.value)}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-all cursor-pointer ${
                            active
                              ? st.badge
                              : "bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700"
                          }`}
                        >
                          {st.label}
                        </button>
                      );
                    })}
                  </div>

                  {/* Compact Expandable Row for Time In / Time Out / Extra Hours / Fine */}
                  <details className="group pt-1 border-t border-slate-200/70 dark:border-slate-700/70">
                    <summary className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 cursor-pointer select-none flex items-center justify-between">
                      <span>
                        Time In / Time Out / Extra Hours / Fine
                        {(Number(row.late_minutes) > 0 ||
                          Number(row.overtime_hours) > 0 ||
                          Number(row.fine_amount) > 0) && (
                          <span className="ml-1.5 text-[10px] font-mono text-slate-500">
                            ({row.check_in || "—"}–{row.check_out || "—"} | Extra hours: {row.overtime_hours})
                          </span>
                        )}
                      </span>
                      <span className="text-[10px] text-slate-400 group-open:rotate-180 transition-transform">
                        ▼
                      </span>
                    </summary>
                    <div className="grid grid-cols-2 gap-2 pt-2 text-[11px]">
                      <div>
                        <label className="block text-[10px] text-slate-500 mb-0.5">Time In</label>
                        <input
                          type="time"
                          value={row.check_in || ""}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "check_in", e.target.value)
                          }
                          className="w-full h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-slate-500 mb-0.5">Time Out</label>
                        <input
                          type="time"
                          value={row.check_out || ""}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "check_out", e.target.value)
                          }
                          className="w-full h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-slate-500 mb-0.5">Late (minutes)</label>
                        <input
                          type="number"
                          min="0"
                          value={row.late_minutes}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "late_minutes", e.target.value)
                          }
                          className="w-full h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-slate-500 mb-0.5">Extra Hours</label>
                        <input
                          type="number"
                          step="0.5"
                          min="0"
                          value={row.overtime_hours}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "overtime_hours", e.target.value)
                          }
                          className="w-full h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-slate-500 mb-0.5">Fine (money cut)</label>
                        <input
                          type="number"
                          step="any"
                          min="0"
                          value={row.fine_amount}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "fine_amount", e.target.value)
                          }
                          className="w-full h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] text-slate-500 mb-0.5">Notes</label>
                        <input
                          type="text"
                          placeholder="Write note..."
                          value={row.notes || ""}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "notes", e.target.value)
                          }
                          className="w-full h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs"
                        />
                      </div>
                    </div>
                  </details>
                </div>
              ))
            )}
          </div>

          <div className="hidden md:block overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700">
            <table className="index-table w-full text-xs text-left">
              <thead className="bg-slate-50 dark:bg-slate-900/80 text-slate-500 dark:text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-200 dark:border-slate-700">
                <tr>
                  <th className="py-2.5 px-3">Employee and Duty Time</th>
                  <th className="py-2.5 px-3">Present / Absent</th>
                  <th className="py-2.5 px-3">Time In</th>
                  <th className="py-2.5 px-3">Time Out</th>
                  <th className="py-2.5 px-3">Late (minutes)</th>
                  <th className="py-2.5 px-3">Extra Hours</th>
                  <th className="py-2.5 px-3">Fine (money cut)</th>
                  <th className="py-2.5 px-3">Note</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-700/60">
                {loadingAttendance ? (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-slate-400">
                      Loading attendance...
                    </td>
                  </tr>
                ) : attendanceSheet.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-slate-400">
                      No working employees found. Add employees in the Employees tab first.
                    </td>
                  </tr>
                ) : (
                  attendanceSheet.map((row) => (
                    <tr
                      key={row.employee_id}
                      className="hover:bg-slate-50/80 dark:hover:bg-slate-700/30"
                    >
                      <td className="py-2 px-3">
                        <div className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                          <span>{row.employee_name}</span>
                          {row.is_marked && (
                            <span className="px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-emerald-500/15 text-emerald-600">
                              Saved
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {row.designation} • {row.shift_name} ({row.shift_start}–{row.shift_end})
                        </div>
                      </td>
                      <td className="py-2 px-3">
                        <select
                          value={row.status}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "status", e.target.value)
                          }
                          className="h-8 px-2.5 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-semibold"
                        >
                          {ATTENDANCE_STATUSES.map((st) => (
                            <option key={st.value} value={st.value}>
                              {st.label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="py-2 px-3">
                        <input
                          type="time"
                          value={row.check_in || ""}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "check_in", e.target.value)
                          }
                          className="h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-mono"
                        />
                      </td>
                      <td className="py-2 px-3">
                        <input
                          type="time"
                          value={row.check_out || ""}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "check_out", e.target.value)
                          }
                          className="h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-mono"
                        />
                      </td>
                      <td className="py-2 px-3">
                        <input
                          type="number"
                          min="0"
                          value={row.late_minutes}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "late_minutes", e.target.value)
                          }
                          className="w-20 h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-mono"
                        />
                      </td>
                      <td className="py-2 px-3">
                        <input
                          type="number"
                          step="0.5"
                          min="0"
                          value={row.overtime_hours}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "overtime_hours", e.target.value)
                          }
                          className="w-20 h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-mono"
                        />
                      </td>
                      <td className="py-2 px-3">
                        <input
                          type="number"
                          step="any"
                          min="0"
                          value={row.fine_amount}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "fine_amount", e.target.value)
                          }
                          className="w-24 h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs font-mono"
                        />
                      </td>
                      <td className="py-2 px-3">
                        <input
                          type="text"
                          placeholder="Write note..."
                          value={row.notes || ""}
                          onChange={(e) =>
                            updateAttendanceRow(row.employee_id, "notes", e.target.value)
                          }
                          className="w-40 h-8 px-2 rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-xs"
                        />
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
  );
}

// HR "Employees" tab — split out of HrPayrollCenter (Perf Batch 5) so
// opening HR parses only the active tab. JSX moved verbatim; shell
// state/handlers arrive via the ctx prop, wording unchanged.
import { IconCash as BanknotesIcon, IconPlus as PlusIcon } from "@tabler/icons-react";
import { DeleteIcon, EditIcon } from "@/components/ActionIcons.jsx";
import { DEPARTMENTS, workingLabel } from "./hrShared.js";

export default function HrEmployeesTab({ ctx }) {
  const { btnPrimary, empDeptFilter, empSearch, empStatusFilter, filteredEmployees, fmtCurrency, handleDeleteEmployee, handleOpenAddEmployee, handleOpenAdvanceModal, handleOpenEditEmployee, handleOpenHistory, setEmpDeptFilter, setEmpSearch, setEmpStatusFilter } = ctx;
  return (
<div role="tabpanel" id="hr-panel-employees" aria-labelledby="hr-tab-employees" className="bg-white dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700/80 rounded-2xl p-4 shadow-xs space-y-4">
          <p className="text-sm text-slate-700 dark:text-slate-200">All employees are here. Press <strong>See History</strong> to see one employee's attendance, salary and advance money.</p>
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                placeholder="Search name, code, phone or job..."
                value={empSearch}
                onChange={(e) => setEmpSearch(e.target.value)}
                className="h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 text-xs w-full sm:w-64"
              />
              <select
                value={empDeptFilter}
                onChange={(e) => setEmpDeptFilter(e.target.value)}
                className="h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 text-xs"
              >
                <option value="all">All Work Groups</option>
                {DEPARTMENTS.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
              <select
                value={empStatusFilter}
                onChange={(e) => setEmpStatusFilter(e.target.value)}
                className="h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 text-xs"
              >
                <option value="all">Working or Not — All</option>
                <option value="active">Active</option>
                <option value="on_leave">On Leave</option>
                <option value="inactive">Not Working</option>
              </select>
            </div>

            <button
              type="button"
              onClick={handleOpenAddEmployee}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold rounded-xl theme-btn-primary cursor-pointer ${btnPrimary.className}`}
              style={btnPrimary.style}
            >
              <PlusIcon className="w-4 h-4" />
              <span>Add Employee</span>
            </button>
          </div>

          <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700">
            <table className="index-table w-full text-xs text-left">
              <thead className="bg-slate-50 dark:bg-slate-900/80 text-slate-500 dark:text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-200 dark:border-slate-700">
                <tr>
                  <th className="py-2.5 px-3">Employee</th>
                  <th className="py-2.5 px-3">Job / Post</th>
                  <th className="py-2.5 px-3">Shift</th>
                  <th className="py-2.5 px-3 text-right">Fixed Salary + Extra Money</th>
                  <th className="py-2.5 px-3">Sales Commission</th>
                  <th className="py-2.5 px-3 text-right">Advance Still to Return</th>
                  <th className="py-2.5 px-3 text-center">Working?</th>
                  <th className="py-2.5 px-3 text-right">Do</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-700/60">
                {filteredEmployees.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-slate-400">
                      No employee found. Press "Add Employee" to add your first employee.
                    </td>
                  </tr>
                ) : (
                  filteredEmployees.map((emp) => (
                    <tr
                      key={emp.id}
                      className="hover:bg-slate-50/80 dark:hover:bg-slate-700/30 transition-colors"
                    >
                      <td className="py-2.5 px-3">
                        <div className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                          <span>{emp.name}</span>
                          <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300">
                            {emp.employee_code}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 flex items-center gap-2 mt-0.5">
                          {emp.phone && <span>{emp.phone}</span>}
                          {emp.user && (
                            <span className="px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-600 dark:text-blue-400 text-[10px] font-semibold">
                              Login: {emp.user.name}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-semibold text-slate-800 dark:text-slate-200">
                          {emp.designation}
                        </div>
                        <div className="text-[11px] text-slate-500">{emp.department}</div>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-medium">{emp.shift_name}</div>
                        <div className="text-[11px] font-mono text-slate-500">
                          {emp.shift_start}–{emp.shift_end} ({emp.working_days_per_month} days in month)
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono">
                        <div className="font-bold text-slate-900 dark:text-white">
                          {fmtCurrency(Number(emp.basic_salary || 0) + Number(emp.default_allowances || 0))}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          Fixed salary: {fmtCurrency(emp.basic_salary)} | Extra hours: {fmtCurrency(emp.hourly_overtime_rate)} per hour
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        {emp.commission_type === "none" ? (
                          <span className="text-slate-400">No commission</span>
                        ) : (
                          <div>
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-500/15 text-purple-700 dark:text-purple-300 border border-purple-500/30">
                              {emp.commission_type === "net_sales_percent"
                                ? `${emp.commission_rate}% of total sale`
                                : emp.commission_type === "gross_profit_percent"
                                ? `${emp.commission_rate}% of profit on sale`
                                : `${fmtCurrency(emp.commission_rate)} on every bill`}
                            </span>
                            {Number(emp.monthly_sales_target) > 0 && (
                              <div className="text-[10px] text-slate-500 mt-0.5 font-mono">
                                Sale goal: {fmtCurrency(emp.monthly_sales_target)} (extra {fmtCurrency(emp.target_bonus_amount)} if done)
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono">
                        <span
                          className={`font-bold ${
                            Number(emp.advance_balance) > 0
                              ? "text-amber-600 dark:text-amber-400"
                              : "text-slate-400"
                          }`}
                        >
                          {fmtCurrency(emp.advance_balance)}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                            emp.status === "active"
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : emp.status === "on_leave"
                              ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                              : "bg-slate-500/15 text-slate-600 dark:text-slate-400"
                          }`}
                        >
                          {workingLabel(emp.status)}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleOpenHistory(emp)}
                            className="px-3 py-1.5 rounded-lg text-xs font-bold border border-slate-300 dark:border-slate-600 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer"
                            title={`See full history of ${emp.name}: attendance, salary, advance money and commission`}
                          >
                            See History
                          </button>
                          <button
                            type="button"
                            onClick={() => handleOpenAdvanceModal(emp, "advance")}
                            className="p-1.5 rounded-lg text-amber-600 hover:bg-amber-50 dark:hover:bg-amber-950/50 cursor-pointer"
                            title="Give Advance"
                          >
                            <BanknotesIcon className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleOpenEditEmployee(emp)}
                            className="p-1.5 rounded-lg text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/50 cursor-pointer"
                            title="Change Employee"
                          >
                            <EditIcon className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteEmployee(emp)}
                            className="p-1.5 rounded-lg text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50 cursor-pointer"
                            title="Delete Employee"
                          >
                            <DeleteIcon className="w-4 h-4" />
                          </button>
                        </div>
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

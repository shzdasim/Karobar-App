// HR "Salary" tab — split out of HrPayrollCenter (Perf Batch 5) so
// opening HR parses only the active tab. JSX moved verbatim; shell
// state/handlers arrive via the ctx prop, wording unchanged.
import { IconRefresh as ArrowPathIcon, IconRosetteDiscountCheck as CheckBadgeIcon } from "@tabler/icons-react";
import { PrintIcon } from "@/components/ActionIcons.jsx";
import React from "react";
import { defaultTreasuryAccountId, normalizeHrMethod, paidLabel } from "./hrShared.js";

export default function HrSalaryTab({ ctx }) {
  const { activePayrollRun, autoDeductAdvances, btnPrimary, fmtCurrency, generatingPayroll, handleGeneratePayroll, handleOpenEditPayslip, selectedPayrollMonth, setAutoDeductAdvances, setPayAllRunModal, setPayForm, setPayingPayslip, setPrintingPayslip, setSelectedPayrollMonth, todayIso, treasuryAccounts } = ctx;
  return (
<div role="tabpanel" id="hr-panel-payroll" aria-labelledby="hr-tab-payroll" className="space-y-4">
          {/* Monthly Payroll Generator & Run Selector */}
          <div className="bg-white dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700/80 rounded-2xl p-4 shadow-xs space-y-4">
            <p className="text-sm text-slate-700 dark:text-slate-200">Choose month, press <strong>Make Salary List</strong>, check salary to give, then press <strong>Pay Salary</strong>.</p>
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-700">
              <div className="flex flex-wrap items-center gap-3">
                <div>
                  <label className="block text-[10px] font-bold uppercase text-slate-400 mb-0.5">
                    Salary Month
                  </label>
                  <input
                    type="month"
                    value={selectedPayrollMonth}
                    onChange={(e) => setSelectedPayrollMonth(e.target.value)}
                    className="h-9 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 text-xs font-mono font-bold"
                  />
                </div>

                <label className="inline-flex items-center gap-2 text-xs mt-4 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={autoDeductAdvances}
                    onChange={(e) => setAutoDeductAdvances(e.target.checked)}
                    className="rounded border-slate-300 text-blue-600"
                  />
                  <span>Take advance still to return back from salary (automatic)</span>
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={generatingPayroll}
                  onClick={handleGeneratePayroll}
                  className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-xl theme-btn-primary cursor-pointer disabled:opacity-50 ${btnPrimary.className}`}
                  style={btnPrimary.style}
                >
                  <ArrowPathIcon className={`w-4 h-4 ${generatingPayroll ? "animate-spin" : ""}`} />
                  <span>
                    {generatingPayroll
                      ? "Making salary list..."
                      : `Make Salary List (${selectedPayrollMonth})`}
                  </span>
                </button>

                {activePayrollRun && activePayrollRun.status !== "paid" && (
                  <button
                    type="button"
                    onClick={() => {
                      setPayForm({
                        payment_method: "cash",
                        account_id: defaultTreasuryAccountId(treasuryAccounts, "cash"),
                        cheque_status: "pending",
                        date: todayIso,
                      });
                      setPayAllRunModal(activePayrollRun);
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer"
                  >
                    <CheckBadgeIcon className="w-4 h-4" />
                    <span>Pay Salary to All</span>
                  </button>
                )}
              </div>
            </div>

            {activePayrollRun ? (
              <div className="space-y-3">
                {/* Run Summary Strip */}
                <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
                  <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-700">
                    <span className="text-[10px] uppercase font-bold text-slate-400">Salary List No.</span>
                    <div className="font-mono font-bold text-xs mt-0.5">
                      {activePayrollRun.run_number}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-700">
                    <span className="text-[10px] uppercase font-bold text-slate-400">
                      Fixed Salary + Extra Money
                    </span>
                    <div className="font-mono font-bold text-xs mt-0.5">
                      {fmtCurrency(
                        Number(activePayrollRun.total_basic || 0) +
                          Number(activePayrollRun.total_allowances || 0)
                      )}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-purple-50/60 dark:bg-purple-950/30 border border-purple-200/60 dark:border-purple-800/60">
                    <span className="text-[10px] uppercase font-bold text-purple-600 dark:text-purple-400">
                      Commission + Bonus + Extra Hours
                    </span>
                    <div className="font-mono font-bold text-xs text-purple-700 dark:text-purple-300 mt-0.5">
                      {fmtCurrency(
                        Number(activePayrollRun.total_commissions || 0) +
                          Number(activePayrollRun.total_bonuses || 0) +
                          Number(activePayrollRun.total_overtime || 0)
                      )}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-amber-50/60 dark:bg-amber-950/30 border border-amber-200/60 dark:border-amber-800/60">
                    <span className="text-[10px] uppercase font-bold text-amber-600 dark:text-amber-400">
                      Advance Taken Back From Salary
                    </span>
                    <div className="font-mono font-bold text-xs text-amber-700 dark:text-amber-300 mt-0.5">
                      {fmtCurrency(activePayrollRun.total_advance_deductions)}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-rose-50/60 dark:bg-rose-950/30 border border-rose-200/60 dark:border-rose-800/60">
                    <span className="text-[10px] uppercase font-bold text-rose-600 dark:text-rose-400">
                      Total Money Cut
                    </span>
                    <div className="font-mono font-bold text-xs text-rose-700 dark:text-rose-300 mt-0.5">
                      {fmtCurrency(activePayrollRun.total_deductions)}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-blue-50/60 dark:bg-blue-950/30 border border-blue-200/60 dark:border-blue-800/60">
                    <span className="text-[10px] uppercase font-bold text-blue-600 dark:text-blue-400">
                      Salary to Give
                    </span>
                    <div className="font-mono font-bold text-sm text-blue-700 dark:text-blue-300 mt-0.5">
                      {fmtCurrency(activePayrollRun.total_net_payable)}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-xl bg-emerald-50/60 dark:bg-emerald-950/30 border border-emerald-200/60 dark:border-emerald-800/60">
                    <span className="text-[10px] uppercase font-bold text-emerald-600 dark:text-emerald-400">
                      Salary Already Given
                    </span>
                    <div className="font-mono font-bold text-sm text-emerald-700 dark:text-emerald-300 mt-0.5">
                      {fmtCurrency(activePayrollRun.total_paid)}
                    </div>
                  </div>
                </div>

                {/* Payslips Table */}
                <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700">
                  <table className="index-table w-full text-xs text-left">
                    <thead className="bg-slate-50 dark:bg-slate-900/80 text-slate-500 dark:text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-200 dark:border-slate-700">
                      <tr>
                        <th className="py-2.5 px-3">Employee</th>
                        <th className="py-2.5 px-3 text-center">Attendance</th>
                        <th className="py-2.5 px-3 text-right">Fixed + Extra</th>
                        <th className="py-2.5 px-3 text-right">Extra Hours + Bonus</th>
                        <th className="py-2.5 px-3 text-right">Sales Commission</th>
                        <th className="py-2.5 px-3 text-right">Absent / Fine Cut</th>
                        <th className="py-2.5 px-3 text-right">Advance Taken Back</th>
                        <th className="py-2.5 px-3 text-right">Salary to Give</th>
                        <th className="py-2.5 px-3 text-center">Working?</th>
                        <th className="py-2.5 px-3 text-right">Do</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-700/60">
                      {(activePayrollRun.items || []).map((item) => (
                        <React.Fragment key={item.id}>
                        <tr className="hover:bg-slate-50/80 dark:hover:bg-slate-700/30">
                          <td className="py-2.5 px-3">
                            <div className="font-bold text-slate-900 dark:text-white">
                              {item.employee?.name}
                            </div>
                            <div className="text-[10px] text-slate-500">
                              {item.employee?.employee_code} • {item.employee?.designation}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-center font-mono text-[11px]">
                            <span className="text-emerald-600 font-bold">
                              Present: {item.present_days}
                            </span>{" "}
                            /{" "}
                            <span className="text-rose-600 font-bold">
                              Absent: {item.absent_days}
                            </span>{" "}
                            /{" "}
                            <span className="text-blue-600">Extra hours: {item.overtime_hours}</span>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono">
                            {fmtCurrency(Number(item.basic_salary || 0) + Number(item.allowances || 0))}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono">
                            {fmtCurrency(
                              Number(item.overtime_pay || 0) +
                                Number(item.target_bonus || 0) +
                                Number(item.other_bonus || 0)
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-purple-600 dark:text-purple-400 font-semibold">
                            {fmtCurrency(item.sales_commission)}
                            {Number(item.sales_invoices_count) > 0 && (
                              <div className="text-[10px] text-slate-400">
                                {item.sales_invoices_count} bills (sale {fmtCurrency(item.sales_volume)})
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-rose-600">
                            {fmtCurrency(
                              Number(item.absence_deduction || 0) +
                                Number(item.late_or_fine_deduction || 0) +
                                Number(item.other_deduction || 0)
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-amber-600 font-semibold">
                            {fmtCurrency(item.advance_deduction)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-900 dark:text-white text-sm">
                            {fmtCurrency(item.net_payable)}
                          </td>
                          <td className="py-2.5 px-3 text-center">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                item.payment_status === "paid"
                                  ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                                  : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                              }`}
                            >
                              {paidLabel(item.payment_status)}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            <div className="inline-flex items-center gap-1">
                              {item.payment_status !== "paid" && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleOpenEditPayslip(item)}
                                    className="px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-200 cursor-pointer"
                                    title="Change Salary"
                                  >
                                    Change
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setPayForm({
                                        payment_method: normalizeHrMethod(item.payment_method),
                                        account_id: defaultTreasuryAccountId(
                                          treasuryAccounts,
                                          item.payment_method
                                        ),
                                        cheque_status: "pending",
                                        date: todayIso,
                                      });
                                      setPayingPayslip(item);
                                    }}
                                    className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer whitespace-nowrap"
                                    title="Pay Salary"
                                  >
                                    Pay Salary
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  setPrintingPayslip({
                                    ...item,
                                    period_month: activePayrollRun.period_month,
                                    run_number: activePayrollRun.run_number,
                                  })
                                }
                                className="p-1.5 rounded-lg text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/50 cursor-pointer"
                                title="See / Print Salary Slip"
                              >
                                <PrintIcon className="w-4 h-4" />
                              </button>
                            </div>
                          </td>
                        </tr>
                        <tr className="bg-white dark:bg-slate-800">
                          <td colSpan={10} className="py-1.5 px-3 text-[11px] text-slate-700 dark:text-slate-200 whitespace-normal break-words">
                            <span className="font-bold">How salary is made: </span>
                            <span className="font-mono">
                              Fixed salary {fmtCurrency(item.basic_salary)} + extra money {fmtCurrency(item.allowances)} + extra hours {fmtCurrency(item.overtime_pay)} + commission {fmtCurrency(item.sales_commission)} + bonus {fmtCurrency(Number(item.target_bonus || 0) + Number(item.other_bonus || 0))}, minus absent cut {fmtCurrency(item.absence_deduction)}, minus fine {fmtCurrency(item.late_or_fine_deduction)}, minus advance taken back from salary {fmtCurrency(item.advance_deduction)}, minus other cut {fmtCurrency(item.other_deduction)} ={" "}
                              <strong>Salary to Give {fmtCurrency(item.net_payable)}</strong>
                            </span>
                          </td>
                        </tr>
                        </React.Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              <div className="py-8 text-center text-xs text-slate-400">
                Salary list is not made for {selectedPayrollMonth} yet. Press{" "}
                <strong>"Make Salary List ({selectedPayrollMonth})"</strong> above. Attendance,
                commission and advance taken back from salary will be counted for you.
              </div>
            )}
          </div>

        </div>
  );
}

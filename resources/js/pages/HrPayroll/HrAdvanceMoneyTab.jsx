// HR "Advance Money" tab — split out of HrPayrollCenter (Perf Batch 5) so
// opening HR parses only the active tab. JSX moved verbatim; shell
// state/handlers arrive via the ctx prop, wording unchanged.
import { DeleteIcon, EditIcon } from "@/components/ActionIcons.jsx";
import { advanceSourceNote, advanceWhatLabel, cleanAdvanceNote, isCancelledAdvance } from "./hrAdvanceSimple.js";
import { paymentSourceLabel } from "./hrShared.js";

export default function HrAdvanceMoneyTab({ ctx }) {
  const { advanceEmployeeFilter, advanceFilterEmployee, advanceRows, advanceSearch, advanceTotals, cashAccount, employees, fmtCurrency, handleAdvanceChequeStatus, handleDeleteAdvance, handleOpenAdvanceModal, handleOpenEditAdvance, hiddenCancelledCount, monthLabel, selectedPayrollMonth, setAdvanceEmployeeFilter, setAdvanceSearch, setSelectedPayrollMonth, setShowCancelledAdvances, showCancelledAdvances } = ctx;
  return (
<div role="tabpanel" id="hr-panel-advances" aria-labelledby="hr-tab-advances" className="space-y-4">
          <div className="bg-white dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700/80 rounded-2xl p-4 sm:p-5 shadow-xs space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-slate-900 dark:text-white">
                  Advance Money — money given before salary (kharcha)
                </h2>
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  Fresh data for <strong>{monthLabel(selectedPayrollMonth)}</strong> only. Old advance is shown separately below.
                  Give advance money, save money returned, or fix a wrong entry with Change / Delete.
                  {cashAccount ? <> Cash in drawer: <strong className="font-mono">{fmtCurrency(cashAccount.current_balance)}</strong></> : null}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleOpenAdvanceModal(advanceFilterEmployee, "repayment")}
                  className="px-5 py-3 rounded-xl text-base font-bold border border-emerald-400 dark:border-emerald-700 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 cursor-pointer"
                >
                  Money Returned
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenAdvanceModal(advanceFilterEmployee, "advance")}
                  className="px-5 py-3 rounded-xl text-base font-bold bg-amber-500 hover:bg-amber-600 text-white cursor-pointer"
                >
                  + Add Money — Give Advance
                </button>
              </div>
            </div>

            <div className="flex flex-col md:flex-row md:items-end gap-3">
              <div className="md:w-52">
                <label htmlFor="advance-month" className="block text-sm font-bold mb-1">Month</label>
                <input
                  id="advance-month"
                  type="month"
                  value={selectedPayrollMonth}
                  onChange={(e) => e.target.value && setSelectedPayrollMonth(e.target.value)}
                  className="w-full h-11 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 text-base font-bold"
                />
              </div>
              <div className="md:w-64">
                <label htmlFor="advance-employee-filter" className="block text-sm font-bold mb-1">Employee</label>
                <select
                  id="advance-employee-filter"
                  value={advanceEmployeeFilter}
                  onChange={(e) => setAdvanceEmployeeFilter(e.target.value)}
                  className="w-full h-11 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 text-base"
                >
                  <option value="all">All employees</option>
                  {employees.map((emp) => (
                    <option key={emp.id} value={emp.id}>{emp.name}</option>
                  ))}
                </select>
              </div>
              <div className="flex-1">
                <label htmlFor="advance-search" className="block text-sm font-bold mb-1">Search</label>
                <input
                  id="advance-search"
                  type="search"
                  value={advanceSearch}
                  onChange={(e) => setAdvanceSearch(e.target.value)}
                  placeholder="Employee name or note"
                  className="w-full h-11 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 text-base"
                />
              </div>
              <label className="inline-flex items-center gap-2 h-11 px-3 rounded-xl border border-slate-300 dark:border-slate-600 text-sm font-bold cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={showCancelledAdvances}
                  onChange={(e) => setShowCancelledAdvances(e.target.checked)}
                  className="w-5 h-5"
                />
                Show cancelled{hiddenCancelledCount ? ` (${hiddenCancelledCount})` : ""}
              </label>
            </div>

            <div className="rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 px-4 py-3 text-base sm:text-lg text-slate-900 dark:text-slate-100">
              <strong>{advanceFilterEmployee ? advanceFilterEmployee.name : "All employees"} — {monthLabel(selectedPayrollMonth)}:</strong>{" "}
              Old advance brought from last month <strong className="font-mono">Rs {fmtCurrency(advanceTotals.opening)}</strong>
              {" + "}Given this month <strong className="font-mono">Rs {fmtCurrency(advanceTotals.given)}</strong>
              {" − "}Returned this month <strong className="font-mono">Rs {fmtCurrency(advanceTotals.returned)}</strong>
              {" − "}Advance taken back from salary this month <strong className="font-mono">Rs {fmtCurrency(advanceTotals.takenBackFromSalary)}</strong>
              {" = "}<strong>Still to return <span className="font-mono">Rs {fmtCurrency(advanceTotals.stillToReturn)}</span></strong>
            </div>

            <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700">
              <table className="index-table w-full text-sm text-left">
                <thead className="bg-slate-50 dark:bg-slate-900/80 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-700">
                  <tr>
                    <th className="py-3 px-3">Date</th>
                    <th className="py-3 px-3">Employee</th>
                    <th className="py-3 px-3">What Happened</th>
                    <th className="py-3 px-3 text-right">Amount</th>
                    <th className="py-3 px-3 text-right">Still to Return</th>
                    <th className="py-3 px-3">Note</th>
                    <th className="py-3 px-3">Do</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-700/60">
                  {advanceRows.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-slate-500 dark:text-slate-400">
                        {advanceSearch || advanceEmployeeFilter !== "all"
                          ? `No advance money found in ${monthLabel(selectedPayrollMonth)} for this search.`
                          : `No advance money in ${monthLabel(selectedPayrollMonth)} yet. Old advance, if any, is in the total above.`}
                      </td>
                    </tr>
                  ) : (
                    advanceRows.map((adv) => {
                      const cancelled = isCancelledAdvance(adv);
                      const sourceNote = advanceSourceNote(adv, paymentSourceLabel(adv));
                      const note = cleanAdvanceNote(adv);
                      return (
                      <tr key={adv.id} className={cancelled ? "opacity-55" : "hover:bg-slate-50/80 dark:hover:bg-slate-700/30"}>
                        <td className="py-3 px-3 whitespace-nowrap">{(adv.date || "").slice(0, 10)}</td>
                        <td className="py-3 px-3 font-bold">{adv.employee?.name}</td>
                        <td className="py-3 px-3">
                          <span className={`inline-block px-2.5 py-1 rounded-full text-xs font-bold ${
                            cancelled
                              ? "bg-slate-500/15 text-slate-600 dark:text-slate-300"
                              : adv.type === "advance"
                                ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                                : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                          }`}>
                            {advanceWhatLabel(adv)}
                          </span>
                          {sourceNote ? <span className="block mt-1 text-xs text-slate-500 dark:text-slate-400">{sourceNote}</span> : null}
                        </td>
                        <td className={`py-3 px-3 text-right font-mono font-bold whitespace-nowrap ${cancelled ? "" : adv.type === "advance" ? "text-amber-600" : "text-emerald-600"}`}>
                          {adv.type === "advance" ? "+" : "−"}{fmtCurrency(adv.amount)}
                        </td>
                        <td className="py-3 px-3 text-right font-mono font-semibold whitespace-nowrap">
                          {fmtCurrency(adv.balance_after)}
                        </td>
                        <td className="py-3 px-3 text-slate-600 dark:text-slate-300">{note}</td>
                        <td className="py-3 px-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                          {!cancelled && adv.cheque_status === "pending" && (
                            <button type="button" onClick={() => handleAdvanceChequeStatus(adv, "cleared")} className="px-2.5 py-1.5 rounded-lg text-xs font-bold border border-emerald-300 dark:border-emerald-700 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 cursor-pointer">
                              Cheque Cleared
                            </button>
                          )}
                          {!cancelled && adv.cheque_status === "cleared" && (
                            <button type="button" onClick={() => handleAdvanceChequeStatus(adv, "bounced")} className="px-2.5 py-1.5 rounded-lg text-xs font-bold border border-rose-300 dark:border-rose-700 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 cursor-pointer">
                              Cheque Bounced
                            </button>
                          )}
                          {!cancelled && ["advance", "repayment"].includes(adv.type) ? (
                            <>
                              <button type="button" onClick={() => handleOpenEditAdvance(adv)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold border border-slate-300 dark:border-slate-600 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer" title="Change this entry — money will be corrected">
                                <EditIcon className="w-4 h-4" /> Change
                              </button>
                              <button type="button" onClick={() => handleDeleteAdvance(adv)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold border border-rose-300 dark:border-rose-700 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/30 cursor-pointer" title="Delete this entry — money will go back; entry stays in See History">
                                <DeleteIcon className="w-4 h-4" /> Delete
                              </button>
                            </>
                          ) : null}
                          </div>
                        </td>
                      </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            {!showCancelledAdvances && hiddenCancelledCount > 0 ? (
              <p className="text-sm text-slate-500 dark:text-slate-400">
                {hiddenCancelledCount} cancelled {hiddenCancelledCount === 1 ? "entry is" : "entries are"} hidden. Tick “Show cancelled” to see {hiddenCancelledCount === 1 ? "it" : "them"}.
              </p>
            ) : null}
          </div>
        </div>
  );
}

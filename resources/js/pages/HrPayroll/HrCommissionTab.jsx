// HR "Sales Commission" tab — split out of HrPayrollCenter (Perf Batch 5) so
// opening HR parses only the active tab. JSX moved verbatim; shell
// state/handlers arrive via the ctx prop, wording unchanged.

export default function HrCommissionTab({ ctx }) {
  const { commReport, fetchCommissions, fmtCurrency, loadingCommissions, monthLabel, selectedPayrollMonth, setSelectedPayrollMonth } = ctx;
  return (
<div role="tabpanel" id="hr-panel-commissions" aria-labelledby="hr-tab-commissions" className="bg-white dark:bg-slate-800/90 border border-slate-200/80 dark:border-slate-700/80 rounded-2xl p-4 shadow-xs space-y-4">
          <p className="text-sm text-slate-700 dark:text-slate-200">Fresh data for <strong>{monthLabel(selectedPayrollMonth)}</strong> only. Commission is extra money on sale. <strong>Total sale</strong> means sale money after return and discount. <strong>Profit on sale</strong> means money left after buying cost.</p>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <div>
                <label htmlFor="commission-month" className="block text-sm font-bold mb-1">
                  Month
                </label>
                <input
                  id="commission-month"
                  type="month"
                  value={selectedPayrollMonth}
                  onChange={(e) => e.target.value && setSelectedPayrollMonth(e.target.value)}
                  className="h-11 px-3 rounded-xl border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-900 text-base font-bold"
                />
              </div>
              <button
                type="button"
                onClick={fetchCommissions}
                className="px-4 py-3 rounded-xl text-sm font-bold bg-blue-600 text-white hover:bg-blue-700 cursor-pointer"
              >
                Show Commission
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2 sm:gap-3 text-xs font-mono">
              <div className="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-700">
                Total Sale: <strong>{fmtCurrency(commReport?.summary?.total_net_sales)}</strong>
              </div>
              <div className="px-3 py-1.5 rounded-xl bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-bold">
                Profit on Sale: {fmtCurrency(commReport?.summary?.total_gross_profit)}
              </div>
              <div className="px-3 py-1.5 rounded-xl bg-purple-500/15 text-purple-700 dark:text-purple-300 font-bold">
                Commission + Extra Bonus to Give: {fmtCurrency(commReport?.summary?.total_incentives)}
              </div>
            </div>
          </div>

          <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700">
            <table className="index-table w-full text-xs text-left">
              <thead className="bg-slate-50 dark:bg-slate-900/80 text-slate-500 dark:text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-200 dark:border-slate-700">
                <tr>
                  <th className="py-2.5 px-3">Employee</th>
                  <th className="py-2.5 px-3">How Commission Is Counted</th>
                  <th className="py-2.5 px-3 text-center">Bills</th>
                  <th className="py-2.5 px-3 text-right">Total Sale</th>
                  <th className="py-2.5 px-3 text-right">Profit on Sale</th>
                  <th className="py-2.5 px-3">Sale Goal</th>
                  <th className="py-2.5 px-3 text-right">Commission</th>
                  <th className="py-2.5 px-3 text-right">Extra Bonus</th>
                  <th className="py-2.5 px-3 text-right">Total to Give</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-700/60">
                {loadingCommissions ? (
                  <tr>
                    <td colSpan={9} className="py-8 text-center text-slate-400">
                      Counting commission...
                    </td>
                  </tr>
                ) : (commReport?.rows || []).length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-8 text-center text-slate-400">
                      No working employees found.
                    </td>
                  </tr>
                ) : (
                  (commReport.rows || []).map((row) => (
                    <tr
                      key={row.employee_id}
                      className="hover:bg-slate-50/80 dark:hover:bg-slate-700/30"
                    >
                      <td className="py-2.5 px-3">
                        <div className="font-bold text-slate-900 dark:text-white">
                          {row.employee_name}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {row.employee_code} • {row.designation}
                          {row.user_name ? ` (Login: ${row.user_name})` : ""}
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        {row.commission_type === "none" ? (
                          <span className="text-slate-400">No commission</span>
                        ) : row.commission_type === "net_sales_percent" ? (
                          <span className="font-semibold text-purple-600 dark:text-purple-400">
                            {row.commission_rate}% of total sale
                          </span>
                        ) : row.commission_type === "gross_profit_percent" ? (
                          <span className="font-semibold text-indigo-600 dark:text-indigo-400">
                            {row.commission_rate}% of profit on sale
                          </span>
                        ) : (
                          <span className="font-semibold text-blue-600 dark:text-blue-400">
                            {fmtCurrency(row.commission_rate)} on every bill
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-center font-mono font-bold">
                        {row.invoices_count}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold">
                        {fmtCurrency(row.net_sales)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-emerald-600 dark:text-emerald-400 font-semibold">
                        {fmtCurrency(row.gross_profit)}
                      </td>
                      <td className="py-2.5 px-3 w-52">
                        {Number(row.monthly_sales_target) > 0 ? (
                          <div>
                            <div className="flex items-center justify-between text-[10px] font-mono mb-1">
                              <span>
                                {row.target_progress_pct}% of {fmtCurrency(row.monthly_sales_target)}
                              </span>
                              {row.target_achieved && (
                                <span className="text-emerald-600 font-bold">★ Goal Done!</span>
                              )}
                            </div>
                            <div className="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                              <div
                                className={`h-full rounded-full ${
                                  row.target_achieved ? "bg-emerald-500" : "bg-blue-500"
                                }`}
                                style={{
                                  width: `${Math.min(100, Number(row.target_progress_pct || 0))}%`,
                                }}
                              />
                            </div>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-400">No sale goal</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <div className="font-mono font-semibold text-purple-700 dark:text-purple-300">
                          {fmtCurrency(row.commission_earned)}
                        </div>
                        <div className="text-[11px] text-slate-600 dark:text-slate-300 font-mono">
                          {row.commission_type === "net_sales_percent"
                            ? `${row.commission_rate}% of total sale ${fmtCurrency(row.net_sales)} = ${fmtCurrency(row.commission_earned)}`
                            : row.commission_type === "gross_profit_percent"
                            ? `${row.commission_rate}% of profit on sale ${fmtCurrency(row.gross_profit)} = ${fmtCurrency(row.commission_earned)}`
                            : row.commission_type === "fixed_per_invoice"
                            ? `${fmtCurrency(row.commission_rate)} × ${row.invoices_count} bills = ${fmtCurrency(row.commission_earned)}`
                            : "No commission for this employee"}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                        {fmtCurrency(row.target_bonus)}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <div className="font-mono font-bold text-sm text-slate-900 dark:text-white">
                          {fmtCurrency(row.total_incentive)}
                        </div>
                        <div className="text-[11px] text-slate-600 dark:text-slate-300 font-mono">
                          Commission {fmtCurrency(row.commission_earned)} + extra bonus {fmtCurrency(row.target_bonus)} = {fmtCurrency(row.total_incentive)}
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

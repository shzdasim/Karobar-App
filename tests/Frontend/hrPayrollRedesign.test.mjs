import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Perf Batch 5: tabs split into lazy chunks — assertions run over the
// shell + every tab file + shared helpers, same wording contract.
const src = [
  "HrPayrollCenter.jsx",
  "HrEmployeesTab.jsx",
  "HrAttendanceTab.jsx",
  "HrSalaryTab.jsx",
  "HrAdvanceMoneyTab.jsx",
  "HrCommissionTab.jsx",
  "hrShared.js",
]
  .map((f) =>
    fs.readFileSync(
      path.join(process.cwd(), "resources/js/pages/HrPayroll", f),
      "utf8"
    )
  )
  .join("\n");

test("clear top tabs with legacy tab params mapped", () => {
  for (const label of ["Employees", "Attendance", "Salary", "Advance Money", "Sales Commission"]) {
    assert.match(src, new RegExp(`label: "${label}"`));
  }
  assert.match(src, /directory: "employees"/);
  assert.match(src, /payroll: "payroll"/);
  assert.match(src, /commissions: "commissions"/);
  assert.match(src, /role="tablist"/);
  assert.match(src, /aria-selected=\{isActive\}/);
  assert.match(src, /ArrowRight/);
  assert.match(src, /role="tabpanel" id="hr-panel-advances"/);
});

test("advances are their own tab with easy give/repay actions", () => {
  assert.match(src, /activeTab === "advances"/);
  assert.match(src, /Add Money — Give Advance/);
  assert.match(src, /Money Returned/);
  assert.match(src, /See History/);
  assert.match(src, /Pay Salary/);
});

test("advance modal has explicit payment source incl. drawer = Cash in Hand", () => {
  for (const v of ["cash_drawer", "bank", "mobile_wallet", "cheque"]) {
    assert.match(src, new RegExp(`value: "${v}"`));
  }
  assert.match(src, /Cash Drawer \/ Cash in Hand/);
  assert.match(src, /same cash/);
  assert.match(src, /money will be cut from the cash drawer/);
  assert.match(src, /payment_source: source\.value/);
  assert.match(src, /payment_method: source\.method/);
  assert.match(src, /account_id: advanceForm\.account_id/);
});

test("advance rows have Edit and Delete (PUT/DELETE), no Reverse button", () => {
  assert.match(src, /axios\.put\(`\/api\/hr\/advances\/\$\{editingAdvance\.id\}`/);
  assert.match(src, /axios\.delete\(`\/api\/hr\/advances\/\$\{adv\.id\}`\)/);
  assert.match(src, /money will go back where it came from/);
  assert.match(src, /still see this deleted entry in See History/);
  assert.doesNotMatch(src, /handleReverseAdvance/);
});

test("employee History button fetches history and can print it", () => {
  assert.match(src, /onClick=\{\(\) => handleOpenHistory\(emp\)\}/);
  assert.match(src, /axios\.get\(`\/api\/hr\/employees\/\$\{emp\.id\}\/history`, \{ params: \{ month \} \}\)/);
  assert.match(src, /hr-history-print/);
  assert.match(src, /window\.print\(\)/);
  assert.match(src, /Print History/);
});

test("salary and commission rows show simple calculation", () => {
  assert.match(src, /How salary is made:/);
  assert.match(src, /Fixed salary \{fmtCurrency\(item\.basic_salary\)\} \+ extra money/);
  assert.match(src, /minus advance taken back from salary \{fmtCurrency\(item\.advance_deduction\)\}/);
  assert.match(src, /% of total sale/);
  assert.match(src, /% of profit on sale/);
  assert.match(src, /× \$\{row\.invoices_count\} bills/);
});

test("plain layman words: no office jargon on HR screens", () => {
  for (const banned of [
    'label: "Payroll"', 'label: "Advances"', "Disburse", "Outstanding",
    "Recovery", "Treasury Account", "Net Payable", "Gross Earnings",
    "Record Repayment", "audit history", "Net Sales", "Gross Profit",
    "Advance Still Due", "Adjust Payslip", "Print Payslip", "Inactive",
    "Designation", "Department & Job", "Basic Salary + Allowances",
  ]) {
    assert.ok(!src.includes(banned), `jargon still on screen: ${banned}`);
  }
  for (const plain of [
    "Employees, Attendance, Salary, Advance Money & Sales Commission",
    "Give Advance", "Money Returned", "Pay Salary", "See History",
    "Advance Still to Return", "Salary to Give", "Total Money Cut",
    "How salary is made:", "Mark Everyone Present", "Make Salary List",
  ]) {
    assert.ok(src.includes(plain), `plain words missing: ${plain}`);
  }
});

test("advance/history simple: filter, cancelled hidden, one equation, no codes", () => {
  assert.match(src, /id="advance-employee-filter"/);
  assert.match(src, /All employees/);
  assert.match(src, /Show cancelled/);
  assert.match(src, /visibleAdvances\(advances/);
  assert.match(src, /Old advance brought from last month/);
  assert.match(src, /Given this month <strong/);
  assert.match(src, /Advance taken back from salary this month <strong/);
  assert.ok(!src.includes("Cut from salary"), "old confusing words still there");
  assert.match(src, /id="advance-month"/);
  assert.match(src, /id="commission-month"/);
  assert.match(src, /id="history-month"/);
  assert.match(src, /All time/);
  assert.match(src, /Fresh data for/);
  assert.ok(!src.includes("payrollRuns[0]"), "salary must not fall back to old month");
  assert.match(src, /Still to return <span/);
  assert.match(src, /visibleHistoryTimeline\(timeline, showCancelledHistory, historyMonth\)/);
  assert.match(src, /Advance money:/);
  // Advance list + history no longer print entry codes or repeat cash source.
  assert.ok(!src.includes("{adv.advance_number}"), "advance code still in list");
  assert.ok(!src.includes("Money From / Went To"), "repeated source column still there");
  assert.ok(!src.includes("Still to Return After This"), "long header still there");
  assert.ok(!src.includes("summaryEntries"), "8 history summary boxes still there");
});

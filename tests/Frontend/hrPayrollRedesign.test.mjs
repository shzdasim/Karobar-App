import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const src = fs.readFileSync(
  path.join(process.cwd(), "resources/js/pages/HrPayroll/HrPayrollCenter.jsx"),
  "utf8"
);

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
  assert.match(src, /axios\.get\(`\/api\/hr\/employees\/\$\{emp\.id\}\/history`\)/);
  assert.match(src, /hr-history-print/);
  assert.match(src, /window\.print\(\)/);
  assert.match(src, /Print History/);
});

test("salary and commission rows show simple calculation", () => {
  assert.match(src, /How salary is made:/);
  assert.match(src, /Fixed salary \{fmtCurrency\(item\.basic_salary\)\} \+ extra money/);
  assert.match(src, /minus advance money cut \{fmtCurrency\(item\.advance_deduction\)\}/);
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

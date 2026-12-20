import test from "node:test";
import assert from "node:assert/strict";
import {
  advanceEquation,
  advanceSourceNote,
  cancelledAdvanceCount,
  cleanAdvanceNote,
  visibleAdvances,
  visibleHistoryTimeline,
} from "../../resources/js/pages/HrPayroll/hrAdvanceSimple.js";

// Malik's live example (2026-12-20 screenshots): Hasnat all-time given
// 9,050, advance taken back from salary 8,000, still to return 1,050.
// December fresh month: old 2,580 brought from November + given 6,470
// - taken back 8,000 = 1,050. A cancelled 1,000 pair
// on 17 Dec must not count and must stay hidden by default. Zain
// still to return 10,000, so all employees = 11,050.
const hasnat = { id: 1, name: "HASNAT AHMED" };
const zain = { id: 3, name: "ZAIN SHAH" };
const rows = [
  { id: 1, employee_id: 1, employee: hasnat, type: "advance", amount: 1000, date: "2026-11-06", description: "HASNA NA LIYE ASIM SY QIST KY LIYE" },
  { id: 2, employee_id: 1, employee: hasnat, type: "advance", amount: 1000, date: "2026-11-11", description: "hasnat ko paisy diye" },
  { id: 3, employee_id: 1, employee: hasnat, type: "advance", amount: 580, date: "2026-11-14", description: "Salary advance to HASNAT AHMED" },
  { id: 4, employee_id: 1, employee: hasnat, type: "advance", amount: 3330, date: "2026-12-01", description: "Medicine" },
  { id: 5, employee_id: 1, employee: hasnat, type: "advance", amount: 2000, date: "2026-12-01", description: "advance lia" },
  { id: 6, employee_id: 1, employee: hasnat, type: "advance", amount: 90, date: "2026-12-02", description: "Salary advance to HASNAT AHMED" },
  { id: 7, employee_id: 1, employee: hasnat, type: "payroll_deduction", amount: 8000, date: "2026-12-03", description: "Payroll advance deduction (2026-12) for HASNAT AHMED" },
  { id: 8, employee_id: 1, employee: hasnat, type: "advance", amount: 150, date: "2026-12-08", description: "Salary advance to HASNAT AHMED" },
  { id: 9, employee_id: 1, employee: hasnat, type: "advance", amount: 600, date: "2026-12-09", description: "Salary advance to HASNAT AHMED" },
  { id: 10, employee_id: 1, employee: hasnat, type: "advance", amount: 1000, date: "2026-12-17", is_reversed: true, description: "Salary advance to HASNAT AHMED" },
  { id: 11, employee_id: 1, employee: hasnat, type: "reversal", amount: 1000, date: "2026-12-17", description: "Reversal of advance ADV-20261217-001 (HASNAT AHMED)" },
  { id: 12, employee_id: 1, employee: hasnat, type: "advance", amount: 300, date: "2026-12-20", description: "Advance money given to HASNAT AHMED" },
  { id: 13, employee_id: 3, employee: zain, type: "advance", amount: 5000, date: "2026-12-02", description: "Salary advance to ZAIN SHAH" },
  { id: 14, employee_id: 3, employee: zain, type: "advance", amount: 5000, date: "2026-12-08", description: "REMAINING PAYMENT" },
];

test("Hasnat December fresh month: old 2580 + given 6470 - taken back 8000 = 1050", () => {
  assert.deepEqual(advanceEquation(rows, { employeeId: 1, month: "2026-12" }), {
    opening: 2580,
    given: 6470,
    returned: 0,
    takenBackFromSalary: 8000,
    cutFromSalary: 8000,
    stillToReturn: 1050,
  });
  assert.deepEqual(advanceEquation(rows, { month: "2026-12" }), {
    opening: 2580,
    given: 16470,
    returned: 0,
    takenBackFromSalary: 8000,
    cutFromSalary: 8000,
    stillToReturn: 11050,
  });
  // January starts fresh: nothing given, old 1,050 only brought forward.
  assert.deepEqual(advanceEquation(rows, { employeeId: 1, month: "2027-01" }), {
    opening: 1050,
    given: 0,
    returned: 0,
    takenBackFromSalary: 0,
    cutFromSalary: 0,
    stillToReturn: 1050,
  });
  // All time still reconciles.
  assert.equal(advanceEquation(rows, { employeeId: 1 }).given, 9050);
  assert.equal(advanceEquation(rows, { employeeId: 1 }).stillToReturn, 1050);
});

test("advance list shows only selected month", () => {
  const dec = visibleAdvances(rows, { employeeId: 1, month: "2026-12" });
  assert.ok(dec.length > 0 && dec.every((r) => r.date.startsWith("2026-12")));
  assert.equal(cancelledAdvanceCount(rows, 1, "2026-12"), 2);
  assert.equal(cancelledAdvanceCount(rows, 1, "2026-11"), 0);
});

test("cancelled pair hidden by default, shown only on request", () => {
  const shown = visibleAdvances(rows, { employeeId: 1 });
  assert.ok(!shown.some((r) => r.id === 10 || r.id === 11));
  assert.equal(cancelledAdvanceCount(rows, 1), 2);
  const withCancelled = visibleAdvances(rows, { employeeId: 1, showCancelled: true });
  assert.ok(withCancelled.some((r) => r.id === 10));
  assert.ok(withCancelled.some((r) => r.id === 11));
});

test("employee filter and search", () => {
  assert.ok(visibleAdvances(rows, { employeeId: 3 }).every((r) => r.employee_id === 3));
  assert.deepEqual(visibleAdvances(rows, { search: "medicine" }).map((r) => r.id), [4]);
  assert.deepEqual(visibleAdvances(rows, { search: "zain" }).map((r) => r.id), [13, 14]);
});

test("computer notes hidden, user notes kept, cash source not repeated", () => {
  assert.equal(cleanAdvanceNote(rows[2]), "");
  assert.equal(cleanAdvanceNote(rows[3]), "Medicine");
  assert.equal(cleanAdvanceNote(rows[10]), "");
  assert.equal(advanceSourceNote(rows[0], "Cash Drawer / Cash in Hand"), "");
  assert.equal(
    advanceSourceNote({ account: { name: "Meezan" } }, "Bank Account"),
    "Bank Account · Meezan"
  );
});

test("history timeline hides cancelled and filters month, all time optional", () => {
  const timeline = [
    { date: "2026-12-20", title: "Money given", amount: 300 },
    { date: "2026-11-06", title: "Money given", amount: 1000 },
    { date: "2026-12-17", title: "Cancelled entry", amount: -1000, is_cancelled: true, advance_type: "reversal" },
    { date: "2026-12-17", title: "Cancelled entry", amount: 1000, is_cancelled: true, advance_type: "advance" },
  ];
  assert.deepEqual(visibleHistoryTimeline(timeline, false, "2026-12").map((t) => t.amount), [300]);
  assert.deepEqual(visibleHistoryTimeline(timeline, false, "all").map((t) => t.amount), [300, 1000]);
  assert.equal(visibleHistoryTimeline(timeline, true, "2026-12").length, 3);
});

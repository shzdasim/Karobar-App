// Simple Advance Money / History helpers.
//
// Malik's rule: a common man should understand the screen in one look.
// Cancelled entries (the original entry + its reversal) are audit only:
// hidden unless the user asks to see them. Codes and the repeated
// "Cash Drawer / Cash in Hand" text never reach these helpers' output.

export const isCancelledAdvance = (adv) =>
  Boolean(adv?.deleted_at || adv?.is_deleted || adv?.is_reversed || adv?.type === "reversal");

export function advanceWhatLabel(adv) {
  if (isCancelledAdvance(adv)) return "Cancelled";
  if (adv?.type === "advance") return "Money Given";
  if (adv?.type === "repayment") return "Money Returned";
  if (adv?.type === "payroll_deduction") return "Advance taken back from salary";
  return "Entry";
}

// One plain line per entry. Cash is the normal case, so it is not
// repeated on every row; only bank / wallet / cheque is named.
export function advanceSourceNote(adv, sourceLabel) {
  const label = String(sourceLabel || "");
  if (!label || /cash/i.test(label)) return "";
  const account = adv?.account?.name ? ` · ${adv.account.name}` : "";
  const cheque =
    adv?.cheque_status === "pending"
      ? " · cheque not cleared yet"
      : adv?.cheque_status === "bounced"
        ? " · cheque bounced"
        : "";
  return `${label}${account}${cheque}`;
}

// Notes the computer wrote itself add nothing for a layman; the note
// the user typed (Medicine, kharcha, ...) is kept.
export function cleanAdvanceNote(adv) {
  const note = String(adv?.description || "").trim();
  if (!note) return "";
  const name = String(adv?.employee?.name || "").trim();
  const auto = [
    /^advance money given to /i,
    /^salary advance to /i,
    /^reversal of /i,
    /^deleted (advance|repayment) /i,
    /^payroll advance deduction/i,
    /^advance (cut|taken back) from salary/i,
    /^money returned by /i,
  ];
  if (auto.some((re) => re.test(note))) return "";
  if (name && note.toLowerCase() === name.toLowerCase()) return "";
  return note;
}

export function visibleAdvances(rows, { employeeId = "all", search = "", showCancelled = false, month = null } = {}) {
  const q = String(search || "").trim().toLowerCase();
  return (rows || []).filter((adv) => {
    if (month && String(adv.date || "").slice(0, 7) !== month) return false;
    if (!showCancelled && isCancelledAdvance(adv)) return false;
    if (employeeId !== "all" && String(adv.employee_id) !== String(employeeId)) return false;
    if (!q) return true;
    const hay = [
      adv.employee?.name,
      advanceWhatLabel(adv),
      cleanAdvanceNote(adv),
      adv.description,
      String(adv.date || "").slice(0, 10),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
}

export function cancelledAdvanceCount(rows, employeeId = "all", month = null) {
  return (rows || []).filter(
    (adv) =>
      isCancelledAdvance(adv) &&
      (!month || String(adv.date || "").slice(0, 7) === month) &&
      (employeeId === "all" || String(adv.employee_id) === String(employeeId))
  ).length;
}

const num = (v) => Number(v || 0) || 0;
const round2 = (v) => Math.round(v * 100) / 100;

// Fresh monthly data: old advance is NOT mixed into this month's given.
// Old advance brought from last month + given this month
//   - returned this month - advance taken back from salary this month
//   = still to return at month end.
// Cancelled/deleted entries never count. Without a month, opening is 0
// and the totals are all-time (History "All time").
export function advanceEquation(rows, { employeeId = "all", month = null } = {}) {
  const mine = (rows || []).filter(
    (adv) =>
      !isCancelledAdvance(adv) &&
      (employeeId === "all" || String(adv.employee_id) === String(employeeId))
  );
  const signed = (a) => (a.type === "advance" ? num(a.amount) : -num(a.amount));
  const inMonth = (a) => !month || String(a.date || "").slice(0, 7) === month;
  const opening = month
    ? round2(mine.filter((a) => String(a.date || "").slice(0, 7) < month).reduce((sum, a) => sum + signed(a), 0))
    : 0;
  const monthRows = mine.filter(inMonth);
  const given = round2(monthRows.filter((a) => a.type === "advance").reduce((sum, a) => sum + num(a.amount), 0));
  const returned = round2(monthRows.filter((a) => a.type === "repayment").reduce((sum, a) => sum + num(a.amount), 0));
  const takenBackFromSalary = round2(
    monthRows.filter((a) => a.type === "payroll_deduction").reduce((sum, a) => sum + num(a.amount), 0)
  );
  return {
    opening,
    given,
    returned,
    takenBackFromSalary,
    cutFromSalary: takenBackFromSalary,
    stillToReturn: round2(opening + given - returned - takenBackFromSalary),
  };
}

// History timeline: one month by default, or all time; cancelled hidden.
export function visibleHistoryTimeline(items, showCancelled = false, month = null) {
  return (items || []).filter((item) => {
    if (month && month !== "all" && String(item?.date || "").slice(0, 7) !== month) return false;
    if (showCancelled) return true;
    return !(item?.is_cancelled || item?.is_deleted || item?.advance_type === "reversal");
  });
}

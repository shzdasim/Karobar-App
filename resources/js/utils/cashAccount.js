// Canonical Cash in Hand identification for account selects
// (2026-12-17 audit): the ledger account select offered BOTH an
// empty-value "Cash in Hand" option (server resolves the canonical
// drawer account) AND the canonical account row itself from
// /api/accounts — two identical labels with different values.
// The canonical row is the default cash account (code 'cash_drawer',
// is_default, named "Cash in Hand…"); the empty option already
// represents it, so it is excluded from the listed options and a
// stored canonical account_id displays as the empty option.
export function isCanonicalCashAccount(account) {
  if (!account || account.type !== "cash") return false;
  if (account.code === "cash_drawer") return true;
  if (account.is_default === true || account.is_default === 1 || account.is_default === "1") return true;
  return /^cash in hand\b/i.test(String(account.name || "").trim());
}

// Options for a manual-ledger account select: accounts of the method's
// type, minus the canonical Cash in Hand row when method is cash (the
// empty "Cash in Hand" option is that account). Other cash accounts
// stay selectable — the server honours an explicit cash account_id.
export function ledgerAccountOptions(accounts, method, methodAccountType) {
  const type = methodAccountType[method || "cash"];
  return (accounts || []).filter(
    (a) => a.type === type && !((method || "cash") === "cash" && isCanonicalCashAccount(a))
  );
}

// Select value to display: a stored canonical Cash in Hand id shows as
// the empty option (same account), never as a missing/blank option.
export function ledgerAccountSelectValue(accounts, method, accountId) {
  if (!accountId) return "";
  if ((method || "cash") === "cash") {
    const selected = (accounts || []).find((a) => Number(a.id) === Number(accountId));
    if (selected && isCanonicalCashAccount(selected)) return "";
  }
  return accountId;
}

// Party info card — pure display helpers (no React, no network).
// The card shows ONE line on invoice forms:
//   Name • phone • Balance Rs X due/advance • NTN … • Licence …
// and expands to address, old/remaining bills, credit/debit
// leftover, credit limit and terms. Balances come from
// GET /api/party-info/:type/:id (ledger-exact, signed: + due,
// - advance); the selected party object is only a name/phone
// fallback while that loads, never a balance source.

export const isWalkInPartyName = (name) =>
  /walk[\s\-_]*in/i.test(String(name || "").trim());

/** Rs with paisa only when there are paisa: Rs 32,000 / Rs 148.48. */
export function formatPartyMoney(value, symbol = "Rs") {
  const n = Number(value || 0);
  const abs = Math.abs(Math.round(n * 100) / 100);
  const text = abs.toLocaleString("en-PK", {
    minimumFractionDigits: Number.isInteger(abs) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${symbol} ${text}`;
}

/** Signed net -> plain words: due / advance / settled. */
export function balanceLabel(netBalance, symbol = "Rs", word = "Balance") {
  const net = Math.round(Number(netBalance || 0) * 100) / 100;
  if (net > 0.005) return `${word} ${formatPartyMoney(net, symbol)} due`;
  if (net < -0.005) return `${word} ${formatPartyMoney(net, symbol)} advance`;
  return `${word} ${formatPartyMoney(0, symbol)} settled`;
}

export function ntnLabel(info) {
  const ntn = String(info?.tax_number || "").trim();
  return ntn ? `NTN ${ntn}` : "NTN missing";
}

/**
 * Licence display from the endpoint licence object (or a raw
 * customer row as fallback). A number with no expiry on file is
 * "on file", never dressed up as valid and never called missing.
 */
export function licenceDisplay(info, party) {
  const lic = info?.licence || null;
  const number = String(
    lic?.number || party?.drug_licence_no || party?.registration_no || ""
  ).trim();
  const expiry = String(
    lic?.expiry || party?.drug_licence_expiry || party?.registration_expiry || ""
  ).slice(0, 10);
  const kind = lic?.kind || (party?.drug_licence_no ? "drug_licence" : party?.registration_no ? "registration" : null);
  const word = kind === "registration" ? "Registration" : "Licence";
  if (!number) return { status: "missing", word, number: "", expiry, label: `${word} missing` };
  let status = lic?.status || null;
  if (!status) {
    if (!expiry) status = "on_file";
    else {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const exp = new Date(`${expiry}T00:00:00`);
      const days = Math.round((exp - today) / 86400000);
      status = days < 0 ? "expired" : days <= 30 ? "expiring" : "valid";
    }
  }
  if (status === "missing" && !expiry) status = "on_file";
  const label =
    status === "expired" ? `${word} expired`
    : status === "expiring" ? `${word} expiring`
    : status === "on_file" ? `${word} on file`
    : `${word} valid`;
  return { status, word, number, expiry, label };
}

/**
 * The one-line summary segments, in display order. `info` is the
 * endpoint response (null while loading / on error); `party` is the
 * selected party object fallback. Balance/NTN/licence segments only
 * appear once the endpoint answered — a stale party field is never
 * shown as the balance.
 */
export function partyInfoLine({ type, info, party, symbol = "Rs", state = "ready", balanceWord = "Balance" }) {
  const name = info?.name || party?.name || (type === "supplier" ? "Supplier" : "Customer");
  const phone = info?.phone || party?.phone || party?.mobile || "";
  const segments = [{ key: "name", text: name, strong: true }];
  if (phone) segments.push({ key: "phone", text: phone });
  if (state === "loading") {
    segments.push({ key: "balance", text: `Loading ${balanceWord.toLowerCase()}…`, tone: "muted" });
    return segments;
  }
  if (state === "error" || !info) {
    segments.push({ key: "balance", text: `${balanceWord} unavailable`, tone: "warn" });
    return segments;
  }
  const net = Number(info.net_balance || 0);
  segments.push({
    key: "balance",
    text: balanceLabel(net, symbol, balanceWord),
    tone: net > 0.005 ? "due" : net < -0.005 ? "advance" : "settled",
    strong: true,
  });
  segments.push({
    key: "ntn",
    text: ntnLabel(info),
    tone: info.tax_number ? "ok" : "warn",
  });
  // Customers always carry a licence line; suppliers only when a
  // licence is actually on file (they have no licence columns yet).
  const lic = licenceDisplay(info, party);
  if (type === "customer" || lic.number) {
    segments.push({
      key: "licence",
      text: lic.label,
      tone: lic.status === "valid" || lic.status === "on_file" ? "ok"
        : lic.status === "expiring" ? "warn" : "bad",
    });
  }
  if (Number(info.overdue_amount || 0) > 0.005) {
    segments.push({
      key: "overdue",
      text: `Overdue ${formatPartyMoney(info.overdue_amount, symbol)}`,
      tone: "warn",
      strong: true,
    });
  }
  if (info.is_limit_exceeded) {
    segments.push({ key: "limit", text: "Over credit limit", tone: "bad", strong: true });
  }
  if (info.credit_status && info.credit_status !== "active") {
    segments.push({ key: "status", text: String(info.credit_status).replace(/_/g, " "), tone: "bad", strong: true });
  }
  return segments;
}

/** Expanded detail rows: [label, value] pairs, empty values dropped. */
export function partyInfoDetails({ type, info, party, symbol = "Rs" }) {
  if (!info) return [];
  const money = (v) => formatPartyMoney(v, symbol);
  const lic = licenceDisplay(info, party);
  const rows = [];
  const add = (label, value) => {
    if (value !== null && value !== undefined && String(value).trim() !== "") {
      rows.push([label, String(value)]);
    }
  };
  add("Address", info.address);
  add("Phone", info.phone);
  if (info.mobile && info.mobile !== info.phone) add("Mobile", info.mobile);
  add("Email", info.email);
  add("NTN", info.tax_number || "Missing");
  if (info.strn) add("STRN", info.strn);
  if (info.atl_status && info.atl_status !== "unknown") {
    add("ATL", String(info.atl_status).replace(/_/g, " "));
  } else if (info.tax_status) {
    add("Tax status", String(info.tax_status).replace(/_/g, " "));
  }
  if (type === "customer" || lic.number) {
    add(lic.word, lic.number
      ? `${lic.number}${lic.expiry ? ` · expires ${lic.expiry}` : " · no expiry on file"} · ${lic.label.replace(`${lic.word} `, "")}`
      : "Missing");
  }
  add("Credit limit",
    Number(info.credit_limit) > 0 ? money(info.credit_limit) : "Unlimited");
  add("Terms", Number(info.credit_days) > 0 ? `${info.credit_days} days` : "Immediate");
  if (info.available_credit !== null && info.available_credit !== undefined) {
    add("Available credit", money(info.available_credit));
  }
  add("Old / remaining bills",
    `${info.open_bills_count || 0} bill${info.open_bills_count === 1 ? "" : "s"} · ${money(info.open_bills_amount || 0)}`);
  if (Number(info.overdue_amount || 0) > 0.005) {
    add("Overdue",
      `${info.overdue_count} bill${info.overdue_count === 1 ? "" : "s"} · ${money(info.overdue_amount)}${info.oldest_due_date ? ` · oldest due ${info.oldest_due_date}` : ""}`);
  }
  if (Number(info.opening_manual_due || 0) > 0.005) {
    add("Opening / manual due", money(info.opening_manual_due));
  }
  // Credit/debit leftover in accounting words, plain meaning first.
  if (type === "customer") {
    add("Debit leftover (owes us)", money(info.debit_leftover || 0));
    add("Credit leftover (advance)", money(info.credit_leftover || 0));
  } else {
    add("Credit leftover (we owe)", money(info.credit_leftover || 0));
    add("Debit leftover (advance paid)", money(info.debit_leftover || 0));
  }
  if (Number(info.unapplied_credit || 0) > 0.005) {
    add("Unapplied payment credit", money(info.unapplied_credit));
  }
  add("Type", info.distribution_customer_type);
  add("Proprietor", info.proprietor_name);
  add("Contact", [info.contact_person, info.contact_mobile].filter(Boolean).join(" · "));
  add("Town / Area", [info.town_name, info.area_name].filter(Boolean).join(" · "));
  add("Salesman", info.salesman_name);
  return rows;
}

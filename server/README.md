# Karobar-App — Node.js backend (Phase 1)

Express + MySQL replacement for the Laravel backend, core modules only.
The React frontend (already built in `public/build`) is served by this server
and calls the same `/api/*` routes, so it works unchanged.

## Run

```bash
# MySQL must be running (socket /var/run/mysqld/mysqld.sock, root, no password)
# and the `karobar` database created. If the VM restarted, restore it:
bash ~/workspace/mysql-restore.sh        # reinstalls MySQL + re-imports ~/workspace/mysql-dump.sql

cd ~/workspace/Karobar-App/server
npm install                              # once
node src/migrate.js                      # (re)create schema from schema.sql
node src/seed.js                         # seed admin + roles/permissions + settings
node src/index.js                        # listens on http://127.0.0.1:3001
```

## Login

- `POST /api/login` with `{"email":"admin@example.com","password":"password","remember":true}`
- Returns `{ token, user, expires_at, remember_me, is_setup_completed }`.
- Send `Authorization: Bearer <token>` on later calls. Token expiry: 20 min
  by default, 1440 min (24 h) with `remember: true`.

## What is implemented (Phase 1)

- **Auth** — login, logout, `/user`, `/me`, profile, verify/confirm password,
  session extend, forgot/reset password (stub — no mailer wired).
- **Dashboard** — summary, near-expiry (+filters), invoice-counts,
  sales-by-brands, sales-by-category, top-products, kpi-metrics.
- **Products** — index (Laravel paginator shape, indexed prefix search),
  search, by-ids, new-code, available-quantity, substitutes, suppliers,
  export CSV, bulk-update-meta, bulk-destroy, store/show/update/destroy.
- **Brands** — CRUD + search/export + expiry-intimation logic.
- **Categories** — CRUD + search/export (index returns a plain array, as Laravel does).
- **Customers** — CRUD + search/export + credit-summary.
- **Suppliers** — CRUD + search/export + credit-summary.
- **Settings** — show/update, sale-system, currency, setup state/complete,
  license status/activate/deactivate, theme-settings (active/list/CRUD/activate).
- **Users / Roles / Permissions** — CRUD, bulk-action, sync roles/permissions.
- **Support** — product batches (FEFO sort + `is_fefo_recommended`, virtual
 unbatched row, `X-Total/Batched/Unbatched-Units` headers, unassigned-stock
 allocation on store/update, split/merge move-location, destroy blocked when
 sale items reference the batch), formulations, storage-locations,
 notifications (low-stock, expiry-alerts), batch-expiry, user-demands,
 user preferences.
- **Sale invoices** — new-code, search, print-url + public print page, list
 (paginator, customer/posted/sale_type/invoice_type filters, plus optional
 `from`/`to` date range), show, create, update, reverse, delete. Totals are
 server-calculated; stock moves in one transaction with the batched stock
 engine (one product load, one batch load, single CASE UPDATEs — see below).
- **Purchase invoices** — new-code, check-unique, search, list, show, create,
 update, reverse, delete. Batched stock-in with moving weighted average.
- **Payments** — list (+summary), show, record (allocated/unapplied, cheque
 lifecycle), reverse, open-invoices, allocate, available-credits,
 apply-credits, cheque-status.
- **Stock adjustments** — new-code, list, show, create (batch + unbatched,
 worth totals), delete (reverses diffs); update aborts 405 (immutable).
- **Invoice drafts** — list/show/store/update/destroy + post (delegates to the
 sale/purchase invoice store; idempotent re-post).
- **Customer / supplier ledgers** — index (running balance + summary),
 print-url + public print page, store, bulk-update, destroy, rebuild,
 settle-invoice (records a payment for the remaining balance).

## Notes

- MySQL schema is in `schema.sql` (38 tables). Key speed indexes:
 `idx_products_name` on `products.name`, plus FK and date-column indexes
 (notably `sale_invoices` date/status and invoice-item FKs).
- **Batched invoice save (the Phase 2 speed fix):** Laravel/.NET saved long
 invoices with a per-item loop (re-query batches + product, save batch, save
 product — hundreds of round trips for a 50–100 line invoice). Here every
 invoice save runs in ONE transaction: one SELECT for all products
 (FOR UPDATE), one SELECT for all batches (FOR UPDATE), all stock maths in
 memory, then one multi-row CASE UPDATE for products, one for batches, one
 multi-row INSERT for invoice items. Statement count is O(1) in the number
 of lines. Measured on this VM: a 50-line purchase invoice saves in ~50 ms,
 a 50-line sale invoice in ~30 ms. Dates are never wrapped in `DATE()` in
 queries — direct ranges keep the indexes usable.
- The Node backend does **not** enforce Laravel's `licensed` middleware;
 `/api/license/status` reports valid (dev mode).
- Refill-reminder WhatsApp sending, SMTP/WhatsApp/Cube-AI tests and the
 WhatsApp agent are stubs — they return a clear "not configured" message.
- Forgot/reset password returns a generic message (no mailer wired).
- Not yet implemented (Phase 3): accounting, payroll/HR, reports, backups,
 barcodes, cash drawer, stocktake, sale/purchase returns, purchase orders
 (tables exist; receiving validation/sync is partial), and financial-account
 / cash-drawer side effects of payments and ledger settlements (payment
 rows, allocations, invoice totals and ledgers are fully maintained; only
 the account-balance postings are deferred).
- Print pages (`/api/sale-invoices/:id/print`, `/api/customer-ledger/print`,
 `/api/supplier-ledger/print`) are served without Laravel's 5-minute signed
 URL — the print-url endpoints return the plain URL instead.

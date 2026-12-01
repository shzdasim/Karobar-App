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
- **Support** — product batches, formulations, storage-locations,
  notifications (low-stock, expiry-alerts), batch-expiry, user-demands,
  user preferences.

## Notes

- MySQL schema is in `schema.sql` (31 tables). Key speed indexes:
  `idx_products_name` on `products.name`, plus FK and date-column indexes.
- The Node backend does **not** enforce Laravel's `licensed` middleware;
  `/api/license/status` reports valid (dev mode).
- Refill-reminder WhatsApp sending, SMTP/WhatsApp/Cube-AI tests and the
  WhatsApp agent are stubs — they return a clear "not configured" message.
- Forgot/reset password returns a generic message (no mailer wired).
- Phase 2+ (sales/purchase invoices, payments, accounting, payroll, reports,
  backups, barcodes, cash drawer, stocktake, etc.) is **not** implemented yet.

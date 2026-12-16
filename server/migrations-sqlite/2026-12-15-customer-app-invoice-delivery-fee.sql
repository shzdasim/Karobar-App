-- City Pharmacy customer app Phase 1 Slice C (2026-12-15): SQLite twin
-- of migrations/2026-12-15-customer-app-invoice-delivery-fee.sql.
-- See the MySQL file for the evidence + decision (dedicated
-- sale_invoices.delivery_fee column, default 0, included in the invoice
-- total by invoiceCalc; desk flag/note fields on the order tables).
-- Idempotent: "duplicate column name" is ignored by migrate.js.
ALTER TABLE sale_invoices ADD COLUMN delivery_fee NUMERIC(15,2) NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN duplicate_flag INTEGER NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN desk_flags TEXT NULL;
ALTER TABLE order_requests ADD COLUMN confirm_call_note TEXT NULL;
ALTER TABLE order_request_items ADD COLUMN line_note TEXT NULL;

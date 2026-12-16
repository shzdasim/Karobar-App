-- City Pharmacy customer app Phase 1 Slice C (2026-12-15): delivery fee
-- on sale invoices + desk fields on customer orders.
--
-- Evidence (phase1-recon.md #6): delivery charges had NO representation
-- on sale invoices — no delivery_fee/other_charges/shipping column or
-- code path in sale_invoices, invoiceCalc.js or migrations; invoice
-- total was round(max(0, gross - item_discount - bill_discount) + tax).
-- Decision: a dedicated sale_invoices.delivery_fee column (default 0,
-- so every existing invoice is unaffected), added to the invoice total
-- by invoiceCalc.calculateAndValidateSale and persisted by the sale
-- create/update paths. It is NOT an invoice line: a fake product line
-- would move stock/cost and pollute product sales reports.
--
-- Desk fields added here (Slice A schema had nowhere to store them):
-- order_requests.duplicate_flag / desk_flags (JSON array of flag names:
-- possible_duplicate, first_order, high_value, rx, refused_cod_history,
-- confirm_call_required) / confirm_call_note, and
-- order_request_items.line_note (substitute / reduction note).
-- Idempotent: duplicate column errors (1060) are ignored by migrate.js.
ALTER TABLE sale_invoices ADD COLUMN delivery_fee DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN duplicate_flag TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN desk_flags TEXT NULL;
ALTER TABLE order_requests ADD COLUMN confirm_call_note TEXT NULL;
ALTER TABLE order_request_items ADD COLUMN line_note TEXT NULL;

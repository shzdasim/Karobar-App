-- Per-item purchase taxes (2026-12-22): product tax profile
-- (tax_* defaults for new purchase rows), purchase item tax snapshot
-- (gst/further/adv/fed/wht rate + server-computed amount,
-- gst_claimable), and purchase invoice tax totals. The per-item
-- Advance sum is stored in the existing advance_tax_amount column
-- (236H flow), so purchase_invoices gets no adv_tax_amount column.
-- MySQL twin of migrations-sqlite/2026-12-22-purchase-item-taxes.sql.
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE products ADD COLUMN tax_gst_rate DECIMAL(7,4) NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN tax_further_rate DECIMAL(7,4) NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN tax_adv_rate DECIMAL(7,4) NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN tax_fed_rate DECIMAL(7,4) NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN tax_wht_rate DECIMAL(7,4) NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN tax_gst_claimable TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_items ADD COLUMN gst_rate DECIMAL(7,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_items ADD COLUMN gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_items ADD COLUMN gst_claimable TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_items ADD COLUMN further_rate DECIMAL(7,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_items ADD COLUMN further_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_items ADD COLUMN adv_tax_rate DECIMAL(7,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_items ADD COLUMN adv_tax_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_items ADD COLUMN fed_rate DECIMAL(7,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_items ADD COLUMN fed_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_items ADD COLUMN wht_rate DECIMAL(7,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_items ADD COLUMN wht_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoices ADD COLUMN gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoices ADD COLUMN gst_claimable_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoices ADD COLUMN further_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoices ADD COLUMN fed_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoices ADD COLUMN wht_amount DECIMAL(15,2) NOT NULL DEFAULT 0;

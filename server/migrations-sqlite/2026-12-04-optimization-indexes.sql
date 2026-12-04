-- Optimization indexes (2026-12-04, measured on the 84 MB real DB).
-- Same set as schema.sqlite.sql / schema.sql; idempotent (IF NOT EXISTS).
CREATE INDEX IF NOT EXISTS idx_si_date_cover ON sale_invoices ("date", "status", "gross_amount", "item_discount", "discount_amount", "tax_amount", "total");
CREATE INDEX IF NOT EXISTS idx_sii_cogs ON sale_invoice_items ("sale_invoice_id", "product_id", "quantity", "bonus", "cost_price_snapshot", "sub_total");
CREATE INDEX IF NOT EXISTS idx_stocktake_items_session_status ON stocktake_items ("stocktake_session_id", "status");
CREATE INDEX IF NOT EXISTS idx_products_stock_value ON products ("quantity", "avg_price", "unit_purchase_price", "pack_purchase_price", "pack_size");
CREATE INDEX IF NOT EXISTS idx_batches_product_expiry ON batches ("product_id", "batch_number", "expiry_date");
CREATE INDEX IF NOT EXISTS idx_jel_entry ON journal_entry_lines ("journal_entry_id", "id");

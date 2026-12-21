-- Perf Batch 4 (audit M13, 2026-12-20): drop strict prefix-duplicate
-- indexes. Each dropped index is non-unique, non-partial, and its
-- columns are a strict prefix of the named covering index on the same
-- table (same column order/collation), so every lookup it served is
-- served by the covering index — verified per index with
-- EXPLAIN QUERY PLAN on scratch (planner picks the covering index).
-- 391 -> 369 indexes. Definitions also removed from the fresh schemas
-- and runtime ensure-creators so they are not recreated. Exact
-- duplicates of unique indexes (idx_customers_name etc.) are NOT
-- dropped here — outside the strict-prefix scope, kept for follow-up.
-- MySQL has no DROP INDEX IF EXISTS; migrator ignores errno 1091
-- (index already absent) for idempotent re-runs.
-- cash_drawer_transactions.idx_cash_drawer_txns_session_id (session_id) <= idx_cash_drawer_txns_session_type (session_id, type)
ALTER TABLE cash_drawer_transactions DROP INDEX idx_cash_drawer_txns_session_id;
-- customer_allergies.idx_customer_allergies_customer (customer_id) <= customer_allergies_unique (customer_id, allergen, allergen_type)
ALTER TABLE customer_allergies DROP INDEX idx_customer_allergies_customer;
-- expenses.expenses_date_index (date) <= expenses_date_category_index (date, expense_category_id)
ALTER TABLE expenses DROP INDEX expenses_date_index;
-- operator_pins.operator_pins_owner_index (owner_type, owner_id) <= operator_pins_owner_module_unique (owner_type, owner_id, module)
ALTER TABLE operator_pins DROP INDEX operator_pins_owner_index;
-- payment_allocations.payment_allocations_invoice_type_index (invoice_type) <= idx_pa_invoice (invoice_type, invoice_id)
ALTER TABLE payment_allocations DROP INDEX payment_allocations_invoice_type_index;
-- payments.idx_payments_party (party_type, party_id) <= idx_payments_party_date (party_type, party_id, payment_date)
ALTER TABLE payments DROP INDEX idx_payments_party;
-- payments.payments_party_type_index (party_type) <= idx_payments_party_date (party_type, party_id, payment_date)
ALTER TABLE payments DROP INDEX payments_party_type_index;
-- products.idx_products_quantity (quantity) <= idx_products_stock_value (quantity, avg_price, unit_purchase_price, pack_purchase_price, pack_size)
ALTER TABLE products DROP INDEX idx_products_quantity;
-- purchase_invoices.idx_pur_inv_supplier_id (supplier_id) <= idx_purchase_invoices_supplier_date (supplier_id, posted_date)
ALTER TABLE purchase_invoices DROP INDEX idx_pur_inv_supplier_id;
-- purchase_invoices.purchase_invoices_status_index (status) <= idx_purchase_invoices_status_date (status, posted_date)
ALTER TABLE purchase_invoices DROP INDEX purchase_invoices_status_index;
-- refill_plans.idx_refill_plans_customer (customer_id) <= refill_plans_customer_product_unique (customer_id, product_id)
ALTER TABLE refill_plans DROP INDEX idx_refill_plans_customer;
-- sale_invoice_items.idx_sii_sale_invoice_id (sale_invoice_id) <= idx_sii_cogs (sale_invoice_id, product_id, quantity, bonus, cost_price_snapshot, sub_total)
ALTER TABLE sale_invoice_items DROP INDEX idx_sii_sale_invoice_id;
-- sale_invoice_prescriptions.idx_rx_invoice (sale_invoice_id) <= idx_rx_staged (sale_invoice_id, created_at)
ALTER TABLE sale_invoice_prescriptions DROP INDEX idx_rx_invoice;
-- sale_invoices.idx_sale_inv_date (date) <= idx_si_date_cover (date, status, gross_amount, item_discount, discount_amount, tax_amount, total)
ALTER TABLE sale_invoices DROP INDEX idx_sale_inv_date;
-- sale_invoices.idx_sale_inv_customer_id (customer_id) <= idx_sale_invoices_customer_date (customer_id, date)
ALTER TABLE sale_invoices DROP INDEX idx_sale_inv_customer_id;
-- sale_invoices.sale_invoices_salesman_id_index (salesman_id) <= idx_sale_invoices_salesman_date (salesman_id, date)
ALTER TABLE sale_invoices DROP INDEX sale_invoices_salesman_id_index;
-- sale_invoices.sale_invoices_status_index (status) <= idx_sale_invoices_status_date (status, date)
ALTER TABLE sale_invoices DROP INDEX sale_invoices_status_index;
-- stocktake_items.idx_stocktake_items_product_id (product_id) <= idx_stocktake_items_product_batch (product_id, batch_number)
ALTER TABLE stocktake_items DROP INDEX idx_stocktake_items_product_id;
-- stocktake_items.idx_stocktake_items_session_id (stocktake_session_id) <= idx_stocktake_items_session_status (stocktake_session_id, status)
ALTER TABLE stocktake_items DROP INDEX idx_stocktake_items_session_id;
-- user_demands.user_demands_product_id_index (product_id) <= idx_ud_product_status (product_id, status)
ALTER TABLE user_demands DROP INDEX user_demands_product_id_index;
-- whatsapp_accounts.whatsapp_accounts_shop_idx (shop_id) <= whatsapp_accounts_shop_phone_unique (shop_id, phone)
ALTER TABLE whatsapp_accounts DROP INDEX whatsapp_accounts_shop_idx;
-- whatsapp_contacts.whatsapp_contacts_shop_idx (shop_id) <= whatsapp_contacts_shop_phone_unique (shop_id, phone)
ALTER TABLE whatsapp_contacts DROP INDEX whatsapp_contacts_shop_idx;

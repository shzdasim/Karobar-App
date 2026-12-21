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
-- cash_drawer_transactions.idx_cash_drawer_txns_session_id (session_id) <= idx_cash_drawer_txns_session_type (session_id, type)
DROP INDEX IF EXISTS "idx_cash_drawer_txns_session_id";
-- customer_allergies.idx_customer_allergies_customer (customer_id) <= customer_allergies_unique (customer_id, allergen, allergen_type)
DROP INDEX IF EXISTS "idx_customer_allergies_customer";
-- expenses.expenses_date_index (date) <= expenses_date_category_index (date, expense_category_id)
DROP INDEX IF EXISTS "expenses_date_index";
-- operator_pins.operator_pins_owner_index (owner_type, owner_id) <= operator_pins_owner_module_unique (owner_type, owner_id, module)
DROP INDEX IF EXISTS "operator_pins_owner_index";
-- payment_allocations.payment_allocations_invoice_type_index (invoice_type) <= idx_pa_invoice (invoice_type, invoice_id)
DROP INDEX IF EXISTS "payment_allocations_invoice_type_index";
-- payments.idx_payments_party (party_type, party_id) <= idx_payments_party_date (party_type, party_id, payment_date)
DROP INDEX IF EXISTS "idx_payments_party";
-- payments.payments_party_type_index (party_type) <= idx_payments_party_date (party_type, party_id, payment_date)
DROP INDEX IF EXISTS "payments_party_type_index";
-- products.idx_products_quantity (quantity) <= idx_products_stock_value (quantity, avg_price, unit_purchase_price, pack_purchase_price, pack_size)
DROP INDEX IF EXISTS "idx_products_quantity";
-- purchase_invoices.idx_pur_inv_supplier_id (supplier_id) <= idx_purchase_invoices_supplier_date (supplier_id, posted_date)
DROP INDEX IF EXISTS "idx_pur_inv_supplier_id";
-- purchase_invoices.purchase_invoices_status_index (status) <= idx_purchase_invoices_status_date (status, posted_date)
DROP INDEX IF EXISTS "purchase_invoices_status_index";
-- refill_plans.idx_refill_plans_customer (customer_id) <= refill_plans_customer_product_unique (customer_id, product_id)
DROP INDEX IF EXISTS "idx_refill_plans_customer";
-- sale_invoice_items.idx_sii_sale_invoice_id (sale_invoice_id) <= idx_sii_cogs (sale_invoice_id, product_id, quantity, bonus, cost_price_snapshot, sub_total)
DROP INDEX IF EXISTS "idx_sii_sale_invoice_id";
-- sale_invoice_prescriptions.idx_rx_invoice (sale_invoice_id) <= idx_rx_staged (sale_invoice_id, created_at)
DROP INDEX IF EXISTS "idx_rx_invoice";
-- sale_invoices.idx_sale_inv_date (date) <= idx_si_date_cover (date, status, gross_amount, item_discount, discount_amount, tax_amount, total)
DROP INDEX IF EXISTS "idx_sale_inv_date";
-- sale_invoices.idx_sale_inv_customer_id (customer_id) <= idx_sale_invoices_customer_date (customer_id, date)
DROP INDEX IF EXISTS "idx_sale_inv_customer_id";
-- sale_invoices.sale_invoices_salesman_id_index (salesman_id) <= idx_sale_invoices_salesman_date (salesman_id, date)
DROP INDEX IF EXISTS "sale_invoices_salesman_id_index";
-- sale_invoices.sale_invoices_status_index (status) <= idx_sale_invoices_status_date (status, date)
DROP INDEX IF EXISTS "sale_invoices_status_index";
-- stocktake_items.idx_stocktake_items_product_id (product_id) <= idx_stocktake_items_product_batch (product_id, batch_number)
DROP INDEX IF EXISTS "idx_stocktake_items_product_id";
-- stocktake_items.idx_stocktake_items_session_id (stocktake_session_id) <= idx_stocktake_items_session_status (stocktake_session_id, status)
DROP INDEX IF EXISTS "idx_stocktake_items_session_id";
-- user_demands.user_demands_product_id_index (product_id) <= idx_ud_product_status (product_id, status)
DROP INDEX IF EXISTS "user_demands_product_id_index";
-- whatsapp_accounts.whatsapp_accounts_shop_idx (shop_id) <= whatsapp_accounts_shop_phone_unique (shop_id, phone)
DROP INDEX IF EXISTS "whatsapp_accounts_shop_idx";
-- whatsapp_contacts.whatsapp_contacts_shop_idx (shop_id) <= whatsapp_contacts_shop_phone_unique (shop_id, phone)
DROP INDEX IF EXISTS "whatsapp_contacts_shop_idx";

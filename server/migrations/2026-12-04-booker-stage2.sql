-- Stage 2 (Order Booker): order requests + items, shop approval requests,
-- sale_invoices.order_request_id link, desk order-queue permissions.
-- Idempotent: re-running ignores duplicate table/column/key errors (1050/1060/1061).
--
-- PRICING RULE (Stage 2, decided here — see server/src/services/bookerOrders.js):
-- booker orders are wholesale (sale_type 'wholesale'). The booker price for a
-- product at a shop is customer_whole_sale_prices.pack_price when a row exists
-- for that (customer, product), else products.whole_sale_pack_price, else
-- products.pack_sale_price. invoiceCalc.js does NOT read
-- customer_whole_sale_prices, so the catalogue, order-submit and convert paths
-- all resolve the price with this same rule and pass it explicitly.
--
-- STOCK RULE: available packs = FLOOR((products.quantity - expired-batch qty)
-- / products.pack_size). products.quantity is base units, never packs.

-- The booker's order, NOT an invoice: reference is server-issued
-- (ORD-2026-0001). Status lifecycle:
-- received -> under_review -> accepted / rejected -> packing -> invoiced
-- -> dispatched -> delivered; cancelled is the booker's cancel window
-- (received/under_review only). sale_invoice_id is NULL until the desk
-- converts the order; idempotency_key is the phone-generated UUID (UNIQUE —
-- a retry returns the original order, never a duplicate).
CREATE TABLE IF NOT EXISTS order_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  reference VARCHAR(32) NOT NULL,
  booker_user_id BIGINT UNSIGNED NOT NULL,
  customer_id BIGINT UNSIGNED NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'received',
  delivery_note TEXT NULL,
  estimated_total DECIMAL(15,2) NOT NULL DEFAULT 0,
  idempotency_key VARCHAR(100) NOT NULL,
  payload_hash VARCHAR(64) NULL,
  sale_invoice_id BIGINT UNSIGNED NULL,
  rejected_reason TEXT NULL,
  received_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  under_review_at DATETIME NULL,
  accepted_at DATETIME NULL,
  rejected_at DATETIME NULL,
  packing_at DATETIME NULL,
  invoiced_at DATETIME NULL,
  dispatched_at DATETIME NULL,
  delivered_at DATETIME NULL,
  cancelled_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY order_requests_reference_unique (reference),
  UNIQUE KEY order_requests_idempotency_key_unique (idempotency_key),
  KEY order_requests_booker_idx (booker_user_id),
  KEY order_requests_customer_idx (customer_id),
  KEY order_requests_status_idx (status),
  KEY order_requests_sale_invoice_idx (sale_invoice_id)
);

-- One row per order line. pack_size / pack_price are snapshots taken at
-- submit time (never re-priced silently). Quantities are pack OR unit only.
-- needs_stock_confirmation is the Q4 over-stock flag (line accepted as a
-- request, never clamped). trade_scheme_id snapshots the scheme that
-- applied at submit time; the bonus itself is computed at invoice time by
-- invoiceCalc.js (resolveAutoTradeBonus), never by the phone.
CREATE TABLE IF NOT EXISTS order_request_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  order_request_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  pack_size INT NOT NULL,
  pack_quantity DECIMAL(15,3) NOT NULL DEFAULT 0,
  unit_quantity INT NOT NULL DEFAULT 0,
  pack_price DECIMAL(15,2) NOT NULL,
  needs_stock_confirmation TINYINT(1) NOT NULL DEFAULT 0,
  trade_scheme_id BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY order_request_items_order_idx (order_request_id),
  KEY order_request_items_product_idx (product_id),
  CONSTRAINT order_request_items_order_fk FOREIGN KEY (order_request_id)
    REFERENCES order_requests (id) ON DELETE CASCADE
);

-- New shops from the phone (Q2): the customer row is created as pending and
-- joins the booker's route only after a manager approves. A pending shop is
-- visible to its requesting booker as "waiting for approval" and to nobody
-- else's route until approved.
CREATE TABLE IF NOT EXISTS shop_approval_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  customer_id BIGINT UNSIGNED NOT NULL,
  requested_by_booker_id BIGINT UNSIGNED NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  requested_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  decided_by_user_id BIGINT UNSIGNED NULL,
  decided_at DATETIME NULL,
  rejected_reason TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY shop_approval_requests_customer_idx (customer_id),
  KEY shop_approval_requests_booker_idx (requested_by_booker_id),
  KEY shop_approval_requests_status_idx (status)
);

-- Link back from the invoice to the order that became it (plan §7: the link
-- runs both ways — order_requests.sale_invoice_id and this column).
ALTER TABLE sale_invoices ADD COLUMN order_request_id BIGINT UNSIGNED NULL;
CREATE INDEX idx_sale_invoices_order_request_id ON sale_invoices (order_request_id);

-- Desk order-queue permissions (D9/F9). The Booker role does NOT get these —
-- they are desk permissions, granted to Admin by the seeder.
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('booker.orders.view', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('booker.orders.manage', 'sanctum');

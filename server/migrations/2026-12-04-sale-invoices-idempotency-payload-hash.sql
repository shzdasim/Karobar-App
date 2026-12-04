-- SQ5-BUG-01 (fix run 5): bind the idempotency key to the request payload.
-- The key alone is not an identity: the same key with a changed qty /
-- customer / product returned the ORIGINAL sale (200 already_posted) and a
-- retry after reversal returned the REVERSED sale. The fix stores a SHA-256
-- hash of the canonical payload (customer, items, totals, date, method)
-- alongside the key; a same-key retry with a different payload 409s, and a
-- reversed sale releases its key so a retry creates a fresh sale. The hash
-- is computed by the route from the validated payload, never by the client.
-- Idempotent: re-running ignores "duplicate column" (1060).
ALTER TABLE sale_invoices ADD COLUMN idempotency_payload_hash VARCHAR(64) NULL;

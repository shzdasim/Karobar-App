-- SQ6-BUG-07 (fix run 6): bind the payment idempotency key to the request
-- payload. The key alone is not an identity: the same key with a different
-- amount / party / method returned the FIRST payment with 201. The fix
-- stores a SHA-256 hash of the canonical payload (party, amount, method,
-- date, reference/cheque fields, allocations) alongside the key; a same-key
-- retry with a different payload 409s, and a reversed payment releases its
-- key so a retry creates a fresh payment. The hash is computed by
-- services/payments.js from the server-normalised payload, never by the
-- client. Idempotent: re-running ignores "duplicate column" (1060).
ALTER TABLE payments ADD COLUMN idempotency_payload_hash VARCHAR(64) NULL;

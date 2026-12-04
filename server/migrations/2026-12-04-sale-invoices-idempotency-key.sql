-- SQ4-BUG-01 (fix run 4): idempotency key for sale invoices, following the
-- payments precedent (payments.idempotency_key + unique index, generated
-- client-side per checkout in RecordPaymentModal). The old 5-second
-- double-submit window deduped legitimate sequential identical sales; the
-- key scopes dedup to retries of the SAME submission. No-key requests are
-- never deduped. Idempotent: re-running ignores duplicate column/key (1050/1060/1061).
ALTER TABLE sale_invoices ADD COLUMN idempotency_key VARCHAR(100) NULL;
ALTER TABLE sale_invoices ADD UNIQUE KEY sale_invoices_idempotency_key_unique (idempotency_key);

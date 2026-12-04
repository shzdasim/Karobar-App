-- Seed document_sequences from the current table MAX (one-time).
-- The runtime fallback in helpers.js seedDocumentSequence() covers DBs that
-- never run migrate (the server does not migrate at boot), but migrate is
-- the proper seeding point. Idempotent, and self-healing: a stale row is
-- fast-forwarded to the table MAX, never wound back.
INSERT INTO document_sequences (prefix, last_number)
SELECT 'SI', COALESCE(MAX(CAST(substr(posted_number, 4) AS INTEGER)), 0)
FROM sale_invoices WHERE posted_number LIKE 'SI-%'
ON CONFLICT(prefix) DO UPDATE SET last_number = MAX(document_sequences.last_number, excluded.last_number);
INSERT INTO document_sequences (prefix, last_number)
SELECT 'PRD', COALESCE(MAX(CAST(substr(product_code, 5) AS INTEGER)), 0)
FROM products WHERE product_code LIKE 'PRD-%'
ON CONFLICT(prefix) DO UPDATE SET last_number = MAX(document_sequences.last_number, excluded.last_number);

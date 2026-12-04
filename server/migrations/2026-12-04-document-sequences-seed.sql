-- Seed document_sequences from the current table MAX (one-time).
-- The runtime fallback in helpers.js seedDocumentSequence() covers DBs that
-- never run migrate (the server does not migrate at boot), but migrate is
-- the proper seeding point. Idempotent, and self-healing: a stale row is
-- fast-forwarded to the table MAX, never wound back.
INSERT INTO document_sequences (prefix, last_number)
SELECT 'SI', COALESCE(MAX(CAST(SUBSTRING(posted_number, 4) AS UNSIGNED)), 0)
FROM sale_invoices WHERE posted_number REGEXP '^SI-[0-9]+$'
ON DUPLICATE KEY UPDATE last_number = GREATEST(last_number, VALUES(last_number));
INSERT INTO document_sequences (prefix, last_number)
SELECT 'PRD', COALESCE(MAX(CAST(SUBSTRING(product_code, 5) AS UNSIGNED)), 0)
FROM products WHERE product_code REGEXP '^PRD-[0-9]+$'
ON DUPLICATE KEY UPDATE last_number = GREATEST(last_number, VALUES(last_number));

-- SWEEP2-A1-BUG-01: name-only user demands are valid (requesting a product
-- not in the catalogue is the point of the feature), but databases built
-- from a pre-2026-12-04 schema still have user_demands.product_id NOT NULL
-- while both current schemas declare it NULL — the insert 500'd with
-- "NOT NULL constraint failed: user_demands.product_id". Make the column
-- nullable to match the schemas. Idempotent: re-running MODIFY COLUMN to
-- the same definition is a no-op.
ALTER TABLE user_demands MODIFY COLUMN product_id BIGINT UNSIGNED NULL;

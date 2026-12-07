-- SWEEP2-A1-BUG-01 (SQLite port of migrations/2026-12-07-user-demands-product-nullable.sql).
-- SQLite cannot ALTER a column's nullability, so rebuild the table from the
-- current schema.sqlite.sql definition (product_id INTEGER NULL), copying
-- all rows with their ids. The migrator runs with foreign_keys OFF; the FKs
-- are re-declared in the CREATE TABLE below, and the indexes + the
-- updated_at trigger are re-created (DROP TABLE drops the old table's
-- copies). Idempotent: DROP IF EXISTS clears a stale _old table from an
-- interrupted run, and the rebuild preserves every row on re-run.
DROP TABLE IF EXISTS user_demands_old;
ALTER TABLE user_demands RENAME TO user_demands_old;
CREATE TABLE user_demands (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  product_id INTEGER NULL,
  requested_by INTEGER NULL,
  requested_name VARCHAR(255) NOT NULL,
  requested_quantity INTEGER NOT NULL DEFAULT 1,
  notes TEXT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'pending',
  last_notified_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  customer_id INTEGER NULL,
  CONSTRAINT user_demands_requested_by_fk FOREIGN KEY (requested_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT user_demands_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT user_demands_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL
);
INSERT INTO user_demands (id, product_id, requested_by, requested_name, requested_quantity, notes, status, last_notified_at, created_at, updated_at, customer_id)
SELECT id, product_id, requested_by, requested_name, requested_quantity, notes, status, last_notified_at, created_at, updated_at, customer_id FROM user_demands_old;
DROP TABLE user_demands_old;
CREATE INDEX IF NOT EXISTS user_demands_product_id_index ON user_demands ("product_id");
CREATE INDEX IF NOT EXISTS user_demands_status_index ON user_demands ("status");
CREATE INDEX IF NOT EXISTS user_demands_customer_id_index ON user_demands ("customer_id");
CREATE INDEX IF NOT EXISTS idx_ud_product_status ON user_demands ("product_id", "status");
CREATE TRIGGER IF NOT EXISTS trg_user_demands_updated_at AFTER UPDATE ON user_demands FOR EACH ROW BEGIN
  UPDATE user_demands SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- Principal master sync (2027-01-01): products carry their company as
-- brand_id, but distribution_companies started empty, so Claims /
-- Principal Excel / scheme company dropdowns showed nothing. The
-- companies list now syncs a principal per brand that has products.
-- This table remembers brands a person deliberately deleted/unlinked
-- so sync never resurrects them; manual re-add/re-link clears the row.
CREATE TABLE IF NOT EXISTS distribution_company_sync_exclusions (
      brand_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT dist_sync_excl_brand_fk FOREIGN KEY (brand_id)
        REFERENCES brands (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- AI image finder (2026-12-14): candidates (pending until a human approves;
-- NEVER auto-applied), append-only provenance, provider settings (default OFF,
-- provider 'none' = setup error on scan). MySQL twin of migrations-sqlite/2026-12-14-image-finder.sql.
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE settings ADD COLUMN image_finder_enabled TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN image_finder_provider VARCHAR(32) NOT NULL DEFAULT 'none';
ALTER TABLE settings ADD COLUMN image_finder_api_key TEXT NULL;
ALTER TABLE settings ADD COLUMN image_finder_endpoint VARCHAR(1024) NULL;
ALTER TABLE settings ADD COLUMN image_finder_max_results INT NOT NULL DEFAULT 12;
ALTER TABLE settings ADD COLUMN image_finder_max_bytes INT NOT NULL DEFAULT 5242880;
ALTER TABLE settings ADD COLUMN image_finder_trusted_domains TEXT NULL;
CREATE TABLE IF NOT EXISTS image_finder_candidates (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    entity_type VARCHAR(16) NOT NULL,
    entity_id INTEGER NOT NULL,
    query VARCHAR(512) NULL,
    title VARCHAR(512) NULL,
    image_url VARCHAR(2048) NOT NULL,
    thumbnail_url VARCHAR(2048) NULL,
    source_url VARCHAR(2048) NULL,
    source_domain VARCHAR(255) NULL,
    provider VARCHAR(32) NOT NULL DEFAULT 'none',
    score DECIMAL(5,2) NOT NULL DEFAULT 0,
    confidence VARCHAR(16) NOT NULL DEFAULT 'low',
    low_confidence INTEGER NOT NULL DEFAULT 1,
    score_reasons TEXT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    created_by INTEGER NULL,
    reviewed_by INTEGER NULL,
    reviewed_at DATETIME NULL,
    created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS image_finder_provenance (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    entity_type VARCHAR(16) NOT NULL,
    entity_id INTEGER NOT NULL,
    candidate_id INTEGER NULL,
    stored_path VARCHAR(512) NOT NULL,
    source_url VARCHAR(2048) NULL,
    image_url VARCHAR(2048) NULL,
    provider VARCHAR(32) NULL,
    score DECIMAL(5,2) NULL,
    approved_by INTEGER NULL,
    created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_imgfind_cand_entity ON image_finder_candidates (entity_type, entity_id, status);
CREATE INDEX idx_imgfind_cand_status ON image_finder_candidates (status, score);
CREATE INDEX idx_imgfind_prov_entity ON image_finder_provenance (entity_type, entity_id);

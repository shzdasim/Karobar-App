ALTER TABLE document_histories ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE document_histories ADD COLUMN summary TEXT NULL;
ALTER TABLE document_histories ADD COLUMN prev_hash VARCHAR(80) NULL;
ALTER TABLE document_histories ADD COLUMN entry_hash VARCHAR(80) NULL;

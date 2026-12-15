-- Image Finder dual source (2026-12-15): DuckDuckGo + Gemini queries are
-- both consulted and duplicate candidates merge, so provider provenance
-- can be "chemistdirect+duckduckgo+gemini_query_duckduckgo". Widen the
-- provider columns. Safe to re-run; runtime ensure also widens (MySQL).
ALTER TABLE image_finder_candidates MODIFY provider VARCHAR(128) NOT NULL DEFAULT 'none';
ALTER TABLE image_finder_provenance MODIFY provider VARCHAR(128) NULL;

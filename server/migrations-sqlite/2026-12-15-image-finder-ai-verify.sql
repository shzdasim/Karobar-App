-- Image Finder AI verification (2026-12-15): optional Cube-AI second
-- opinion on the top candidates per entity (Gemini vision inline image
-- when a Gemini key is configured, else Groq vision only for a
-- vision-capable configured model, else Groq text on title/source; no
-- key = deterministic scoring). Verdicts only re-rank pending
-- candidates and force "wrong" ones low-confidence; nothing auto-applies.
-- ai_verdict: correct|wrong|uncertain|unchecked (NULL = not yet checked).
-- ai_checked_by: 'gemini-vision:<model>' | 'groq-vision:<model>' |
-- 'groq-text:<model>' | 'deterministic'. ai_mismatches: JSON array.
-- Safe to re-run: the migrator ignores duplicate-column errors, and the
-- runtime ensure in services/imageFinder.js adds any missing column.
ALTER TABLE image_finder_candidates ADD COLUMN ai_verdict VARCHAR(16) NULL;
ALTER TABLE image_finder_candidates ADD COLUMN ai_score NUMERIC(5,2) NULL;
ALTER TABLE image_finder_candidates ADD COLUMN ai_explanation TEXT NULL;
ALTER TABLE image_finder_candidates ADD COLUMN ai_checked_by VARCHAR(128) NULL;
ALTER TABLE image_finder_candidates ADD COLUMN ai_mismatches TEXT NULL;

-- Preserve dictionary entries: some may have existed before this migration.
-- Without per-entry provenance a DELETE could remove user-maintained words.
-- Rollback intentionally does not remove seeded words.
SELECT 1;

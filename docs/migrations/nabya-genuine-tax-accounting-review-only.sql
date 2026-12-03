-- REVIEW ONLY. Not executed. No production permission, no financial activation.
-- Requires reviewed release/schema/backup approval. Existing TEST/development
-- rows and amounts remain unchanged. These two constraints permit explicit LIVE
-- accounting rows only; NULL/unknown payment modes are never classified.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE marketplace_tax_documents
  DROP CONSTRAINT tax_document_environment_check,
  ADD CONSTRAINT tax_document_environment_check
    CHECK (environment IN ('development','test','live')) NOT VALID;
ALTER TABLE marketplace_tax_documents VALIDATE CONSTRAINT tax_document_environment_check;
ALTER TABLE marketplace_tax_issuances
  DROP CONSTRAINT tax_issuance_mode_check,
  ADD CONSTRAINT tax_issuance_mode_check CHECK (mode IN ('test','live')) NOT VALID;
ALTER TABLE marketplace_tax_issuances VALIDATE CONSTRAINT tax_issuance_mode_check;
COMMIT;
-- Rollback code first; never DELETE genuine issued documents to reinstate a
-- TEST-only constraint. Once LIVE rows exist the old constraint cannot safely
-- be restored. Preserve wider constraints and historical immutable documents.

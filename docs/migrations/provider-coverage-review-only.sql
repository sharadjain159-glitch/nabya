-- REVIEW ONLY. Do not apply to a shared or production database without owner approval.
-- Pre-check: the result must be NULL (no existing table).
SELECT to_regclass('public.marketplace_provider_coverage');

BEGIN;
-- CREATE TABLE deliberately aborts if this table already exists.
CREATE TABLE public.marketplace_provider_coverage (
  id text PRIMARY KEY,
  provider_id text NOT NULL,
  coverage jsonb,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX marketplace_provider_coverage_history_idx
  ON public.marketplace_provider_coverage (provider_id, created_at);
COMMIT;
-- A NULL coverage row disables an area. Historical rows remain unchanged.
-- Existing providers receive no assumed boundary, postcode or approval.

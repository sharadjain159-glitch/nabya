-- Additive repair for the two Admin features introduced after the original schema.
-- Run via `schema:admin --apply-local` locally. Shared/production application
-- remains a reviewed migration operation; the server never applies DDL on startup.
-- Execute inside a transaction with short lock and statement timeouts.
CREATE TABLE IF NOT EXISTS public.marketplace_provider_coverage (
  id text PRIMARY KEY,
  provider_id text NOT NULL,
  coverage jsonb,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS marketplace_provider_coverage_history_idx
  ON public.marketplace_provider_coverage (provider_id, created_at);
ALTER TABLE public.marketplace_support_cases
  ADD COLUMN IF NOT EXISTS refund_payment_id text;

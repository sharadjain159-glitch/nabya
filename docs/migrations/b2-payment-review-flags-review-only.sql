-- REVIEW ONLY: DO NOT EXECUTE without explicit production authorisation.
--
-- B2: additive table for the admin payment review queue (orphaned paid attempts).
-- Creates one new table and two indexes. No existing table or row is changed.
--
-- STEP 1 (read-only pre-check, run first):
--
--   SELECT to_regclass('public.marketplace_payment_review_flags');
--     -- expected: NULL (table does not exist yet). If it is not NULL, STOP and
--     -- compare its definition with the CREATE TABLE below before continuing.
--
-- Because the table is new there are no duplicate rows to check. After applying,
-- the application fills it by scanning for captured attempts with no linked
-- order or ride (POST /admin/payments/review-flags/scan).

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $table_guard$
BEGIN
  IF to_regclass('public.marketplace_payment_review_flags') IS NOT NULL THEN
    RAISE EXCEPTION 'marketplace_payment_review_flags already exists; B2 stopped for manual review';
  END IF;
END $table_guard$;

CREATE TABLE public."marketplace_payment_review_flags" (
  "id" text PRIMARY KEY NOT NULL,
  "payment_id" text NOT NULL,
  "resource_type" text NOT NULL,
  "resource_id" text NOT NULL,
  "reason" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "resolved_at" timestamp with time zone,
  "resolved_by" text,
  "resolution_note" text
);

CREATE UNIQUE INDEX "marketplace_payment_review_flags_payment_reason_uidx"
  ON public."marketplace_payment_review_flags" ("payment_id", "reason");
CREATE INDEX "marketplace_payment_review_flags_status_idx"
  ON public."marketplace_payment_review_flags" ("status");

COMMIT;

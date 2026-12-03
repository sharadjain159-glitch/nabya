-- REVIEW ONLY: DO NOT EXECUTE without explicit production authorisation.
--
-- B18: additive table for completion confirmation, timeout escalation and
-- dispute holds. Creates one new table and three indexes. No existing table or
-- row is changed.
--
-- STEP 1 (read-only pre-check, run first):
--
--   SELECT to_regclass('public.marketplace_completion_confirmations');
--     -- expected: NULL (table does not exist yet). If it is not NULL, STOP and
--     -- compare its definition with the CREATE TABLE below before continuing.
--
-- Because the table is new there are no duplicate rows to check. Orders and
-- rides completed before this migration have no row and are never held. Rows
-- appear only as providers/drivers mark new jobs done.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $table_guard$
BEGIN
  IF to_regclass('public.marketplace_completion_confirmations') IS NOT NULL THEN
    RAISE EXCEPTION 'marketplace_completion_confirmations already exists; B18 stopped for manual review';
  END IF;
END $table_guard$;

CREATE TABLE public."marketplace_completion_confirmations" (
  "id" text PRIMARY KEY NOT NULL,
  "resource_type" text NOT NULL,
  "resource_id" text NOT NULL,
  "service_type" text NOT NULL,
  "customer_id" text NOT NULL,
  "state" text DEFAULT 'awaiting_confirmation' NOT NULL,
  "completed_at" timestamp with time zone DEFAULT now() NOT NULL,
  "due_at" timestamp with time zone NOT NULL,
  "confirmed_at" timestamp with time zone,
  "disputed_at" timestamp with time zone,
  "dispute_reason" text,
  "support_case_id" text,
  "escalated_at" timestamp with time zone,
  "resolved_at" timestamp with time zone,
  "resolved_by" text,
  "resolution_note" text
);

CREATE UNIQUE INDEX "marketplace_completion_confirmations_resource_uidx"
  ON public."marketplace_completion_confirmations" ("resource_type", "resource_id");
CREATE INDEX "marketplace_completion_confirmations_state_due_idx"
  ON public."marketplace_completion_confirmations" ("state", "due_at");
CREATE INDEX "marketplace_completion_confirmations_customer_idx"
  ON public."marketplace_completion_confirmations" ("customer_id");

COMMIT;

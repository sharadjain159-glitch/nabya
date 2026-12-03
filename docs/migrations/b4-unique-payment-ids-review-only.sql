-- REVIEW ONLY: DO NOT EXECUTE without explicit production authorisation.
--
-- B4: additive unique indexes on Stripe object IDs and the transfer attempt key.
-- No UPDATE, DELETE or DROP. Nullable columns stay nullable; Postgres treats NULLs
-- as distinct, so unset values never conflict.
--
-- STEP 1 (read-only, run first, every query must return ZERO rows):
--
--   SELECT stripe_transfer_id, count(*) FROM marketplace_payouts
--     WHERE stripe_transfer_id IS NOT NULL GROUP BY 1 HAVING count(*) > 1;
--   SELECT stripe_transfer_attempt_key, count(*) FROM marketplace_payouts
--     WHERE stripe_transfer_attempt_key IS NOT NULL GROUP BY 1 HAVING count(*) > 1;
--   SELECT stripe_refund_id, count(*) FROM marketplace_refunds
--     WHERE stripe_refund_id IS NOT NULL GROUP BY 1 HAVING count(*) > 1;
--   SELECT stripe_dispute_id, count(*) FROM marketplace_payment_disputes
--     WHERE stripe_dispute_id IS NOT NULL GROUP BY 1 HAVING count(*) > 1;
--   SELECT stripe_mode, stripe_account_id, stripe_payout_id, count(*)
--     FROM marketplace_bank_payout_evidence GROUP BY 1, 2, 3 HAVING count(*) > 1;
--
-- If any query returns rows, STOP: duplicates need a separate reviewed resolution.
-- This file does not delete or merge anything.
--
-- STEP 2: the guarded transaction below repeats the same checks and aborts
-- before creating any index if a duplicate exists.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $dup_guard$
BEGIN
  IF EXISTS (SELECT 1 FROM marketplace_payouts WHERE stripe_transfer_id IS NOT NULL
             GROUP BY stripe_transfer_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Duplicate stripe_transfer_id in marketplace_payouts; B4 stopped';
  END IF;
  IF EXISTS (SELECT 1 FROM marketplace_payouts WHERE stripe_transfer_attempt_key IS NOT NULL
             GROUP BY stripe_transfer_attempt_key HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Duplicate stripe_transfer_attempt_key in marketplace_payouts; B4 stopped';
  END IF;
  IF EXISTS (SELECT 1 FROM marketplace_refunds WHERE stripe_refund_id IS NOT NULL
             GROUP BY stripe_refund_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Duplicate stripe_refund_id in marketplace_refunds; B4 stopped';
  END IF;
  IF EXISTS (SELECT 1 FROM marketplace_payment_disputes WHERE stripe_dispute_id IS NOT NULL
             GROUP BY stripe_dispute_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Duplicate stripe_dispute_id in marketplace_payment_disputes; B4 stopped';
  END IF;
  IF EXISTS (SELECT 1 FROM marketplace_bank_payout_evidence
             GROUP BY stripe_mode, stripe_account_id, stripe_payout_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Duplicate bank payout evidence; B4 stopped';
  END IF;
END $dup_guard$;

CREATE UNIQUE INDEX IF NOT EXISTS "marketplace_payouts_transfer_id_uidx"
  ON public."marketplace_payouts" ("stripe_transfer_id");
CREATE UNIQUE INDEX IF NOT EXISTS "marketplace_payouts_transfer_attempt_key_uidx"
  ON public."marketplace_payouts" ("stripe_transfer_attempt_key");
CREATE UNIQUE INDEX IF NOT EXISTS "marketplace_refunds_stripe_refund_id_uidx"
  ON public."marketplace_refunds" ("stripe_refund_id");
CREATE UNIQUE INDEX IF NOT EXISTS "marketplace_payment_disputes_stripe_dispute_id_uidx"
  ON public."marketplace_payment_disputes" ("stripe_dispute_id");
CREATE UNIQUE INDEX IF NOT EXISTS "marketplace_bank_payout_evidence_payout_uidx"
  ON public."marketplace_bank_payout_evidence" ("stripe_mode", "stripe_account_id", "stripe_payout_id");

COMMIT;

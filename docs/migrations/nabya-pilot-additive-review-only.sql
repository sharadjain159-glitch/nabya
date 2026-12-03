-- REVIEW ONLY: DO NOT EXECUTE without explicit production authorisation.

-- Generated from read-only development/production metadata. No transaction/settings UPDATE, DELETE or DROP.

-- Superseded classification strategy: add nullable stripe_mode with NO DEFAULT.
-- Historical mode remains unknown until independently verified. This guarded
-- file is still REVIEW ONLY and does not classify or reprice any existing row.

-- Validate backup recovery point, production-shaped preview and fingerprint preservation FIRST.

BEGIN;

SET LOCAL lock_timeout = '5s';

SET LOCAL statement_timeout = '60s';

-- A reviewer must supply a session-local manifest, populated from independently
-- verified evidence (never inferred from pi_/acct_ prefixes or the current key).
-- Required columns: payment_id text PRIMARY KEY, verified_mode text,
-- evidence_reference text. An empty manifest is valid only for an empty table.
-- Mixed LIVE/unknown history requires a separate reviewed classification migration.
DO $mode_guard$
BEGIN
  IF to_regclass('pg_temp.nabya_historical_mode_verification') IS NULL THEN
    RAISE EXCEPTION 'Historical Stripe-mode evidence manifest required; migration stopped';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.marketplace_payment_attempts AS attempt
    LEFT JOIN pg_temp.nabya_historical_mode_verification AS evidence ON evidence.payment_id = attempt.id
    WHERE evidence.verified_mode IS DISTINCT FROM 'test'
       OR NULLIF(btrim(evidence.evidence_reference), '') IS NULL
  ) THEN
    RAISE EXCEPTION 'Unverified or LIVE historical attempt; guarded rehearsal stopped';
  END IF;
END $mode_guard$;

CREATE TABLE IF NOT EXISTS public."marketplace_bank_payout_evidence" (
  "id" text NOT NULL,
  "stripe_mode" text NOT NULL,
  "stripe_account_id" text NOT NULL,
  "stripe_payout_id" text NOT NULL,
  "owner_user_id" text NOT NULL,
  "recipient_type" text NOT NULL,
  "status" text NOT NULL,
  "amount_cents" integer NOT NULL,
  "currency" text NOT NULL,
  "arrival_date" timestamp with time zone,
  "failure_code" text,
  "last_event_id" text NOT NULL,
  "observed_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS public."marketplace_conversion_contexts" (
  "payment_id" text NOT NULL,
  "user_id" text NOT NULL,
  "attribution" jsonb,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS public."marketplace_conversions" (
  "id" text NOT NULL,
  "event_key" text NOT NULL,
  "name" text NOT NULL,
  "occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
  "origin" text NOT NULL,
  "environment" text NOT NULL,
  "user_id" text,
  "subject_id" text,
  "service" text,
  "resource_type" text,
  "order_id" text,
  "ride_id" text,
  "payment_id" text,
  "session_id" text,
  "value_cents" integer,
  "currency" text,
  "attribution" jsonb
);

ALTER TABLE public."marketplace_acquisition_leads" ADD COLUMN IF NOT EXISTS "driver_eligibility_approved_at" timestamp with time zone;

ALTER TABLE public."marketplace_driver_accounts" ADD COLUMN IF NOT EXISTS "stripe_live_account_id" text;

ALTER TABLE public."marketplace_driver_accounts" ADD COLUMN IF NOT EXISTS "stripe_live_account_status" text DEFAULT 'not_started'::text NOT NULL;

ALTER TABLE public."marketplace_driver_accounts" ADD COLUMN IF NOT EXISTS "stripe_live_charges_enabled" boolean DEFAULT false NOT NULL;

ALTER TABLE public."marketplace_driver_accounts" ADD COLUMN IF NOT EXISTS "stripe_live_payouts_enabled" boolean DEFAULT false NOT NULL;

ALTER TABLE public."marketplace_driver_accounts" ADD COLUMN IF NOT EXISTS "stripe_live_details_submitted" boolean DEFAULT false NOT NULL;

ALTER TABLE public."marketplace_driver_accounts" ADD COLUMN IF NOT EXISTS "stripe_live_requirements" jsonb;

ALTER TABLE public."marketplace_orders" ADD COLUMN IF NOT EXISTS "delivery_settlement_policy" text;

ALTER TABLE public."marketplace_orders" ADD COLUMN IF NOT EXISTS "pricing_snapshot" jsonb;

ALTER TABLE public."marketplace_payment_attempts" ADD COLUMN IF NOT EXISTS "stripe_charge_id" text;

ALTER TABLE public."marketplace_payment_attempts" ADD COLUMN IF NOT EXISTS "stripe_balance_transaction_id" text;

ALTER TABLE public."marketplace_payment_attempts" ADD COLUMN IF NOT EXISTS "stripe_processing_fee_cents" integer;

ALTER TABLE public."marketplace_payment_attempts" ADD COLUMN IF NOT EXISTS "stripe_destination_account_id" text;

ALTER TABLE public."marketplace_payment_attempts" ADD COLUMN IF NOT EXISTS "stripe_mode" text;

ALTER TABLE public."marketplace_payouts" ADD COLUMN IF NOT EXISTS "policy_version" text;

ALTER TABLE public."marketplace_payouts" ADD COLUMN IF NOT EXISTS "stripe_destination_account_id" text;

ALTER TABLE public."marketplace_payouts" ADD COLUMN IF NOT EXISTS "stripe_charge_id" text;

ALTER TABLE public."marketplace_payouts" ADD COLUMN IF NOT EXISTS "stripe_transfer_group" text;

ALTER TABLE public."marketplace_payouts" ADD COLUMN IF NOT EXISTS "next_retry_at" timestamp with time zone;

ALTER TABLE public."marketplace_payouts" ADD COLUMN IF NOT EXISTS "first_attempt_at" timestamp with time zone;

ALTER TABLE public."marketplace_payouts" ADD COLUMN IF NOT EXISTS "last_attempt_at" timestamp with time zone;

ALTER TABLE public."marketplace_payouts" ADD COLUMN IF NOT EXISTS "recipient_owner_id" text;

ALTER TABLE public."marketplace_payouts" ADD COLUMN IF NOT EXISTS "stripe_transfer_attempt_key" text;

ALTER TABLE public."marketplace_provider_accounts" ADD COLUMN IF NOT EXISTS "stripe_live_account_id" text;

ALTER TABLE public."marketplace_provider_accounts" ADD COLUMN IF NOT EXISTS "stripe_live_account_status" text DEFAULT 'not_started'::text NOT NULL;

ALTER TABLE public."marketplace_provider_accounts" ADD COLUMN IF NOT EXISTS "stripe_live_charges_enabled" boolean DEFAULT false NOT NULL;

ALTER TABLE public."marketplace_provider_accounts" ADD COLUMN IF NOT EXISTS "stripe_live_payouts_enabled" boolean DEFAULT false NOT NULL;

ALTER TABLE public."marketplace_provider_accounts" ADD COLUMN IF NOT EXISTS "stripe_live_details_submitted" boolean DEFAULT false NOT NULL;

ALTER TABLE public."marketplace_provider_accounts" ADD COLUMN IF NOT EXISTS "stripe_live_requirements" jsonb;

ALTER TABLE public."marketplace_rides" ADD COLUMN IF NOT EXISTS "pricing_snapshot" jsonb;

DO $nabya$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketplace_conversion_contexts_pkey' AND conrelid = 'public.marketplace_conversion_contexts'::regclass) THEN ALTER TABLE public."marketplace_conversion_contexts" ADD CONSTRAINT "marketplace_conversion_contexts_pkey" PRIMARY KEY (payment_id); END IF; END $nabya$;

DO $nabya$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketplace_conversions_pkey' AND conrelid = 'public.marketplace_conversions'::regclass) THEN ALTER TABLE public."marketplace_conversions" ADD CONSTRAINT "marketplace_conversions_pkey" PRIMARY KEY (id); END IF; END $nabya$;

DO $nabya$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketplace_bank_payout_evidence_mode_check' AND conrelid = 'public.marketplace_bank_payout_evidence'::regclass) THEN ALTER TABLE public."marketplace_bank_payout_evidence" ADD CONSTRAINT "marketplace_bank_payout_evidence_mode_check" CHECK ((stripe_mode = ANY (ARRAY['test'::text, 'live'::text]))); END IF; END $nabya$;

DO $nabya$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketplace_provider_accounts_stripe_live_status_check' AND conrelid = 'public.marketplace_provider_accounts'::regclass) THEN ALTER TABLE public."marketplace_provider_accounts" ADD CONSTRAINT "marketplace_provider_accounts_stripe_live_status_check" CHECK ((stripe_live_account_status = ANY (ARRAY['not_started'::text, 'pending'::text, 'active'::text, 'restricted'::text]))); END IF; END $nabya$;

DO $nabya$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketplace_driver_accounts_stripe_live_status_check' AND conrelid = 'public.marketplace_driver_accounts'::regclass) THEN ALTER TABLE public."marketplace_driver_accounts" ADD CONSTRAINT "marketplace_driver_accounts_stripe_live_status_check" CHECK ((stripe_live_account_status = ANY (ARRAY['not_started'::text, 'pending'::text, 'active'::text, 'restricted'::text]))); END IF; END $nabya$;

DO $nabya$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketplace_bank_payout_evidence_status_check' AND conrelid = 'public.marketplace_bank_payout_evidence'::regclass) THEN ALTER TABLE public."marketplace_bank_payout_evidence" ADD CONSTRAINT "marketplace_bank_payout_evidence_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'in_transit'::text, 'paid'::text, 'failed'::text, 'canceled'::text]))); END IF; END $nabya$;

DO $nabya$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketplace_bank_payout_evidence_amount_check' AND conrelid = 'public.marketplace_bank_payout_evidence'::regclass) THEN ALTER TABLE public."marketplace_bank_payout_evidence" ADD CONSTRAINT "marketplace_bank_payout_evidence_amount_check" CHECK (((amount_cents > 0) AND (currency = 'aud'::text))); END IF; END $nabya$;

DO $nabya$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'marketplace_bank_payout_evidence_pkey' AND conrelid = 'public.marketplace_bank_payout_evidence'::regclass) THEN ALTER TABLE public."marketplace_bank_payout_evidence" ADD CONSTRAINT "marketplace_bank_payout_evidence_pkey" PRIMARY KEY (id); END IF; END $nabya$;

CREATE UNIQUE INDEX IF NOT EXISTS marketplace_provider_accounts_stripe_live_account_idx ON public.marketplace_provider_accounts USING btree (stripe_live_account_id);

CREATE UNIQUE INDEX IF NOT EXISTS marketplace_driver_accounts_stripe_live_account_idx ON public.marketplace_driver_accounts USING btree (stripe_live_account_id);

CREATE UNIQUE INDEX IF NOT EXISTS marketplace_conversions_event_key_idx ON public.marketplace_conversions USING btree (event_key);

CREATE INDEX IF NOT EXISTS marketplace_bank_payout_evidence_owner_idx ON public.marketplace_bank_payout_evidence USING btree (owner_user_id);

COMMIT;

-- Re-introspect and compare; IF NOT EXISTS is not a substitute for compatibility verification.

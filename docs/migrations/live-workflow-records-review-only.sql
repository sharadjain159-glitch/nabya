-- Prospective records only. Apply through the reviewed Replit Publish diff.
-- No updates/reclassification of old attempts, quotes, transfers or approvals.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
CREATE TABLE public.marketplace_stripe_provisions (
  id text PRIMARY KEY, owner_type text NOT NULL, owner_id text NOT NULL,
  resource_id text NOT NULL, stripe_mode text NOT NULL, request_body jsonb NOT NULL,
  stripe_account_id text, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketplace_stripe_provisions_owner_check CHECK (owner_type IN ('provider','courier')),
  CONSTRAINT marketplace_stripe_provisions_mode_check CHECK (stripe_mode IN ('test','live'))
);
CREATE UNIQUE INDEX marketplace_stripe_provisions_owner_mode_uidx
  ON public.marketplace_stripe_provisions(owner_type, owner_id, stripe_mode);
CREATE UNIQUE INDEX marketplace_stripe_provisions_account_uidx
  ON public.marketplace_stripe_provisions(stripe_mode, stripe_account_id);
CREATE TABLE public.marketplace_checkout_allocations (
  payment_id text PRIMARY KEY,
  stripe_mode text NOT NULL, snapshot jsonb NOT NULL, snapshot_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketplace_checkout_allocations_mode_check CHECK (stripe_mode IN ('test','live')),
  CONSTRAINT marketplace_checkout_allocations_hash_check CHECK (snapshot_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT marketplace_checkout_allocations_payment_id_marketplace_payment_attempts_id_fk
    FOREIGN KEY (payment_id) REFERENCES public.marketplace_payment_attempts(id) ON DELETE RESTRICT
);
COMMIT;

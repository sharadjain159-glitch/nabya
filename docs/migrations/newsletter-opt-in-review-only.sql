-- REVIEW ONLY. Do not execute from the application, shell, or a production SQL
-- console. Replit Publishing owns production schema changes and must generate
-- an interactive diff that the owner reviews.
-- Additive newsletter consent tables only; no existing table or row is altered.

CREATE TABLE marketplace_newsletter_subscribers (
  id text PRIMARY KEY,
  email text NOT NULL,
  normalized_email text NOT NULL,
  first_name text,
  segment text NOT NULL,
  status text NOT NULL DEFAULT 'pending_confirmation',
  consent_version text NOT NULL,
  consent_text text NOT NULL,
  source text NOT NULL DEFAULT 'newsletter_landing',
  utm_source text,
  utm_campaign text,
  utm_medium text,
  consented_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  unsubscribed_at timestamptz,
  suppressed_at timestamptz,
  suppression_reason text,
  suppressed_by text,
  confirmation_token_hash text,
  confirmation_token_expires_at timestamptz,
  unsubscribe_token_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketplace_newsletter_subscribers_segment_check
    CHECK (segment IN ('customer_updates', 'provider_updates', 'both')),
  CONSTRAINT marketplace_newsletter_subscribers_status_check
    CHECK (status IN ('pending_confirmation', 'active', 'unsubscribed', 'suppressed'))
);

CREATE UNIQUE INDEX marketplace_newsletter_subscribers_email_uq
  ON marketplace_newsletter_subscribers (normalized_email);
CREATE UNIQUE INDEX marketplace_newsletter_subscribers_confirm_token_uq
  ON marketplace_newsletter_subscribers (confirmation_token_hash);
CREATE UNIQUE INDEX marketplace_newsletter_subscribers_unsubscribe_token_uq
  ON marketplace_newsletter_subscribers (unsubscribe_token_hash);
CREATE INDEX marketplace_newsletter_subscribers_status_created_idx
  ON marketplace_newsletter_subscribers (status, created_at);
CREATE INDEX marketplace_newsletter_subscribers_segment_status_idx
  ON marketplace_newsletter_subscribers (segment, status);

CREATE TABLE marketplace_newsletter_events (
  id text PRIMARY KEY,
  subscriber_id text NOT NULL
    REFERENCES marketplace_newsletter_subscribers (id) ON DELETE RESTRICT,
  event_type text NOT NULL,
  actor_type text NOT NULL,
  actor_id text,
  previous_status text,
  status text,
  source text NOT NULL,
  details jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketplace_newsletter_events_type_check
    CHECK (event_type IN ('consent_submitted', 'consent_renewed', 'confirmed', 'unsubscribed', 'suppressed')),
  CONSTRAINT marketplace_newsletter_events_actor_check
    CHECK (actor_type IN ('public', 'subscriber', 'admin', 'system'))
);

CREATE INDEX marketplace_newsletter_events_subscriber_occurred_idx
  ON marketplace_newsletter_events (subscriber_id, occurred_at);
CREATE INDEX marketplace_newsletter_events_type_occurred_idx
  ON marketplace_newsletter_events (event_type, occurred_at);

# Current LIVE release preparation — 2026-11-11

Use the [current cutover runbook](../../docs/live-cutover-runbook.md) for the validated engineering release and remaining Replit steps. The dated record below is historical: account onboarding, nomination, held Parcel settlement, persisted-mode paths and non-tax allocation have since been implemented. Historical payment modes are nullable with no inferred default. No production payment or bank arrival is certified by local simulations.

---

# Stripe LIVE preparation — incomplete, no go-live authorization

LIVE is disabled by default and additionally source-locked. Setting the production
feature flag cannot bypass the incomplete-financial-path lock. No real Stripe
requests should be made for validation at this stage.

## Foundations implemented
- Existing STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET remain TEST-only.
- Future LIVE credentials have separate names: STRIPE_LIVE_SECRET_KEY and
  STRIPE_LIVE_WEBHOOK_SECRET. Never copy credentials into code or documentation.
- Future LIVE requires production NODE_ENV and NABYA_LIVE_PAYMENTS_ENABLED=true,
  plus removal of the source lock after completion and authorized validation.
- Provider/courier ownership schemas have separate, initially empty LIVE account
  references and readiness fields. LIVE account routing is not complete.
- Payment attempts have a TEST-default Stripe mode. Checkout rejects reuse of an
  attempt from another mode. LIVE Checkout now selects the LIVE key, records the
  attempt mode, and rejects wrong-mode Session, webhook, or destination evidence;
  the source lock still prevents LIVE use.
- The existing raw-body webhook URL remains TEST-only. The separate future LIVE
  route is /api/stripe/webhook/live and currently fails closed.
- Stripe error responses do not echo raw upstream error messages.
- A fail-closed LIVE order recipient gate now requires active owner/profile and
  acquisition linkage, the latest immutable service-scoped approval, an active
  service launch state, current Phase 6 credential evidence, no active service
  restriction, and no historical or TEST/DEMO fallback. Parcel recipients must
  already be assigned eligible couriers; LIVE does not select or reserve a
  fallback courier.
- A passing recipient gate retrieves the exact LIVE account on every checkout
  request. The fresh response must be LIVE-mode, AU-based, have an applied
  recipient configuration, active transfer and payout capabilities, no current
  or past-due requirements, and the same account ID stored for that recipient.

## Blocking implementation/validation before any go-live
1. Bind every Session, PaymentIntent, Charge, BalanceTransaction, refund,
   dispute, destination transfer, courier settlement and reversal to the
   persisted attempt mode. Several downstream paths still intentionally accept
   TEST objects only. Do not remove the source lock before this is complete.
2. Complete LIVE account webhook/readiness persistence and independently refresh
   LIVE capabilities before every financial operation. Verify actual AU identity,
   recipient transfer capability, requirements, restrictions, platform Accounts
   v2 access and bank-payout eligibility from Stripe. A transfer is not a bank payout.
3. Independently enforce current owner, active acquisition/profile, immutable
   approval, credentials, availability and service restrictions at LIVE checkout.
   TEST/DEMO exceptions and historical fixtures must never qualify for LIVE.
4. Validate concurrent/repeated requests, uncertain POSTs, paid/async-failed/
   expired Sessions, webhook replay and ordering, late fee reconciliation,
   partial/full refunds, destination/application-fee reversals, dispute closure,
   and signed cross-mode/cross-environment rejection. Do not reuse keys after
   the safe idempotency retention window.
5. Verify production pricing from marketplace settings and stored authoritative
   order quotes. Preserve existing commission bases and settlement-policy versions;
   never use a document's assumed percentage or today's settings for a paid order.
   Display an AUD total including all unavoidable delivery/platform fees before
   commitment, with itemized fee disclosure and a matching paid receipt.
6. Have Australian consumer-law, fee-disclosure, refund and privacy language
   reviewed for the actual marketplace/entity and provider arrangements. Preserve
   statutory consumer rights. Do not send addresses, contact details, credentials
   or other unnecessary personal data in Stripe metadata or analytics.
7. After implementation is complete, obtain explicit authorization for separate
   LIVE secret configuration, webhook registration/subscriptions, provider LIVE
   onboarding, schema release, deployment and a tightly controlled first payment.
   Do not overwrite production data with development fixtures.

No Stripe dashboard changes, production schema/data writes, provider approvals,
secret configuration or deployment are part of this preparation.

## Current-state verification (2026-10-11)

Read-only checks of the current Replit production environment found:

- `marketplace_settings.commission` was **6.00%** and `demo_mode` **true** on this
  date (historical observation; 14% has since been approved as the authoritative
  rate, so re-check the live value with `preflight:live`).
  Development currently reads **14.00%** and `demo_mode` **true**. These are
  different environment settings; do not apply the development rate to a
  production quote or completed order.
- Production currently has one active provider profile (food), nine pending
  provider profiles, two pending courier profiles, one approved provider review,
  and one active food acquisition lead. There are no production service
  readiness rows and no production credential records. Because LIVE requires
  an explicitly active service plus current service-scoped credentials, the
  current production state yields **no LIVE-eligible provider/courier** even
  before checking Stripe accounts. Aggregate owner/account-linkage queries
  were not available through the read-only production query interface, so the
  verified owner links and connected-account IDs remain unconfirmed.
- The current production order snapshots (23 rows across seven categories)
  match **6.00% of each stored subtotal**, rounded to cents, for their stored
  commission amounts. Checkout uses each stored order total and commission,
  not today's settings, then adds the separate **A$2.20**
  customer NABYA platform fee. The client disclosure shows the service/order
  total, the A$2.20 fee, and the total charged by Stripe Checkout. A customer
  receipt is limited to the placing account and uses the successful payment
  attempt’s amount/currency plus stored order fields; refunds and disputes are
  shown separately. Stripe processing costs are reconciled from Stripe balance
  transactions and are not added as a separate customer surcharge.
- The production `NABYA_LIVE_PAYMENTS_ENABLED`, `STRIPE_LIVE_SECRET_KEY`, and
  `STRIPE_LIVE_WEBHOOK_SECRET` settings are absent. Existing TEST Stripe secret
  names are present, but their values were not read.
- No LIVE Stripe API request or dashboard read was made. Therefore current
  platform Accounts V2 access, AU live recipient/merchant capabilities, bank
  payout eligibility, actual requirements/restrictions, webhook endpoint mode,
  and event subscriptions remain **unverified**. The current TEST webhook
  subscription snapshot is historical only and is not evidence of current LIVE
  configuration.

The code and current fee presentation are not a legal approval. Australian
consumer-law review must confirm whether the fixed unavoidable customer fee is
disclosed at the required point and in the required form, including on every
service-specific checkout/ride path; review cancellation, refunds, disputes,
GST/tax representation, marketplace/intermediary wording, entity and operator
responsibilities, and privacy notices against the actual business arrangements.
Stripe metadata should remain limited to payment/resource identifiers and
monetary allocation fields: never include addresses, phone numbers, emails,
credential data, or other unnecessary personal data.

Regression coverage added for recipient eligibility, LIVE account mode/country/
capabilities/requirements, persisted-account mismatch, destination mismatch,
attempt/event mode mismatch, and TEST-key responses containing LIVE objects.
Existing payment integration coverage also exercises concurrent Checkout
retries, duplicate and out-of-order webhook delivery, partial refunds, and
disputes. All LIVE operations remain source-locked and no external LIVE
validation has occurred.

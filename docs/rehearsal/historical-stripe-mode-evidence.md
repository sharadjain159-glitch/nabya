# Historical Stripe mode evidence — user-supplied, approval pending

## Source and scope

- Verification date supplied by the user: **2026-10-12, Australia/Sydney**.
- Source: **ChatGPT read-only Stripe connector responses**, independently
  retrieved by the user.
- Reported NABYA Sandbox account: `acct_1UBClnR7UjwTaSpB`.
- The user reports `livemode=false` for all three Checkout Sessions and both
  linked PaymentIntents below.

The Replit Agent has recorded the supplied verification, **not fetched Stripe
objects or reviewed the underlying connector responses**. This document does
not represent independent verification by the Agent or accountable release
reviewer approval. The original response artifacts are not included here.

Attempt indices refer to the numbered historical production-listed attempts,
not database primary keys. No customer data, credentials or secret values are
recorded.

## Reported Checkout Session evidence

| Attempt index | Checkout Session ID | Status | Payment status | Reported `livemode` |
|---|---|---|---|---|
| 1 | `cs_test_b1eqI4K1gvFTORV57vfT79gC23LsDNkvKJWtAiR7KuUAgrq1TgUL2ub0E0` | complete | paid | false |
| 2 | `cs_test_b1QCmfmCgYSZAgwunr32FLnfNLXrsFPEsTVoYg8Q5oWd6RWIZn9ZSEpnCG` | expired | unpaid | false |
| 3 | `cs_test_b10b6tXjb4cB60lUCworWfgKRkNtW0oVdyESolcMz67GchGPITm7bxIfmL` | complete | paid | false |

## Reported PaymentIntent linkage

| Attempt index | Linked PaymentIntent ID | Status | Reported `livemode` |
|---|---|---|---|
| 1 | `pi_3UEdW2R7UjwTaSpB0cl7onnH` | succeeded | false |
| 2 | None — expired, unpaid Session has no linked PaymentIntent | Not applicable | Not applicable |
| 3 | `pi_3UFezrR7UjwTaSpB0pmOvuQA` | succeeded | false |

## Reported LIVE account lookup

The user reports that these identifiers were **not found** in LIVE NABYA account
`acct_1UBClSJE3Pmcg5j1`. This records the supplied lookup result; it is not an
Agent-run search or a claim about every Stripe account or future activity.

## Accountable review and authorization — pending

- Reviewer identity/role: **pending**.
- Review of original connector responses and account context: **pending**.
- Confirmation of Session/PaymentIntent linkage to internal payment-attempt
  records: **pending**.
- Reviewer signature, decision and date: **pending**.
- Authorization to classify/backfill historical database rows: **not granted**.
- Production migration/release approval: **not granted**.

This is documentation only. It does not populate an approved migration manifest,
assign `stripe_mode`, alter historical records, authorize payments, change
release/LIVE locks, or constitute formal security-risk acceptance. Unknown
historical modes must remain unknown until explicitly verified and authorized.

## Independent read-only re-verification — 24 October 2026

This section is NEW evidence, not a rewrite of the 12 October user-supplied
record or a claim that the agent reviewed the original ChatGPT connector output.
The owner subsequently authorized objective verification without requiring
Hasnaat personally. The agent used existing TEST-only `stripeRequest` GET calls
to retrieve the platform Account, all three Checkout Sessions and both
PaymentIntents. No LIVE request, financial mutation or webhook registration ran.

The platform Account matched the Sandbox account identified above. Each Session
matched one of the **three actual production attempt rows** by stored Session ID.
Both PaymentIntents matched their stored IDs and the Session links. All five
objects explicitly returned **livemode=false**. Amounts and currencies matched
the internal attempts, including amount_received for successful PaymentIntents.

| Attempt | Internal reference | Internal status | Stripe result | Stored mode |
|---|---|---|---|---|
| 1 | `stripe-pay-12d8e20e-7770-4117-aa24-d87c1f292c25` | paid | Session complete/paid; linked PI succeeded | NULL, unchanged |
| 2 | `stripe-pay-3ec486b7-f243-4f06-be03-3e9e0097917d` | processing | Session expired/unpaid; no PI | NULL, unchanged |
| 3 | `stripe-pay-ad3e3a28-0c84-4daf-937a-0e49ee85a4a9` | paid | Session complete/paid; linked PI succeeded | NULL, unchanged |

The Session/PI identifiers in the original table above are the exact objects
retrieved. Raw responses containing unnecessary customer data were not saved.
Only minimized matching/status results were retained. This is independent
technical TEST evidence; it is not a signed legal/security/release approval.

**Technical linkage and object-mode evidence are now verified**, superseding
the earlier pending technical linkage check for these objects. Earlier pending
signature/authorization fields remain the historical record, not an automatic
requirement for a particular reviewer. There was no direct LIVE-account
not-found check in this pass; none is needed to turn an explicitly TEST object
into TEST evidence, and no LIVE access is claimed.

Attempt 2 remains a historical internal/processor state mismatch. Preserve both
observations; never call it paid, LIVE, or a currently active checkout merely
because its old internal status is processing. Any future status correction or
mode backfill is a separately authorized production write. No such write was
made or required for this read-only verification.

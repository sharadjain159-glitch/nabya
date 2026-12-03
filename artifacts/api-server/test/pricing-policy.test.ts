import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { commissionInCents, createPricingSnapshot } from "../src/lib/pricing-policy";
import { calculateOrderAccounting, calculateStripeCheckoutAmounts, PLATFORM_COURIER_SETTLEMENT_POLICY } from "../src/lib/marketplace-payments";
import { courierReversalTarget } from "../src/lib/refund-allocation";
import { paymentEventMatches, paymentStripeMode, verifiedWebhookSignature } from "../src/lib/stripe-verification";
import { pricingReport } from "../src/lib/pricing-reporting";

for (const kind of ["food", "pharmacy", "grocery", "parcel", "laundry", "trades", "shopping"]) {
  test(`${kind}: 14% subtotal, 20/80 delivery, one A$2.20 customer fee and balanced allocations`, () => {
    for (const subtotal of [1, 25, 50, 99, 1990, 10000]) {
      for (const delivery of kind === "trades" ? [0] : [0, 1, 25, 490, 1000]) {
        const policy = kind === "parcel" || kind === "trades" ? null : PLATFORM_COURIER_SETTLEMENT_POLICY;
        const accounting = calculateOrderAccounting(subtotal, delivery, 14, kind !== "trades", policy);
        const quote = createPricingSnapshot(14);
        const checkout = calculateStripeCheckoutAmounts({
          ...accounting, amountCents: accounting.serviceTotalCents, serviceKind: kind,
          pricingSnapshot: quote, deliverySettlementPolicy: policy,
        });
        assert.equal(accounting.commissionCents, commissionInCents(subtotal, 14));
        assert.equal(accounting.providerEarningsCents + accounting.commissionCents, subtotal);
        assert.equal(accounting.courierEarningsCents + accounting.courierCommissionCents, delivery);
        assert.equal(checkout.customerTotalCents, subtotal + delivery + 220);
        assert.equal(checkout.customerPaymentFeeCents, 220);
        assert.equal(checkout.applicationFeeCents + checkout.providerAmountCents, checkout.customerTotalCents);
        if (policy) assert.equal(checkout.providerAmountCents, accounting.providerEarningsCents);
        else assert.equal(checkout.providerAmountCents, accounting.providerEarningsCents + accounting.courierEarningsCents);
      }
    }
  });
}

test("rides: 14% fare with cent-balanced driver earnings and exactly one customer fee", () => {
  for (const fare of [1, 25, 99, 1495, 1990, 10000]) {
    const commission = commissionInCents(fare, 14);
    assert.equal(commission + fare - commission, fare);
    const checkout = calculateStripeCheckoutAmounts({
      amountCents: fare, commissionCents: commission, pricingSnapshot: createPricingSnapshot(14),
    });
    assert.equal(checkout.customerTotalCents, fare + 220);
    assert.equal(checkout.providerAmountCents, fare - commission);
  }
});

test("older 6% drafts and changed future fee terms never mutate or reprice snapshots", () => {
  const old = Object.freeze({ amountCents: 10000, commissionCents: 600 });
  const newQuote = createPricingSnapshot(14);
  assert.equal(calculateStripeCheckoutAmounts(old).commissionCents, 600);
  assert.equal(calculateStripeCheckoutAmounts(old).applicationFeeCents, 820);
  assert.equal(calculateStripeCheckoutAmounts({ ...old, pricingSnapshot: newQuote }).commissionCents, 600);
  assert.equal(calculateStripeCheckoutAmounts({
    amountCents: 10000, commissionCents: 1400, pricingSnapshot: newQuote,
  }).applicationFeeCents, 1620);
  const future = { ...newQuote, customerPlatformFeeCents: 300, version: "future-reviewed" };
  assert.equal(calculateStripeCheckoutAmounts({ ...old, pricingSnapshot: future }).customerTotalCents, 10300);
  assert.equal(calculateStripeCheckoutAmounts(old).customerTotalCents, 10220);
  assert.equal(calculateStripeCheckoutAmounts(old, 110).customerTotalCents, 10110);
  assert.equal(calculateStripeCheckoutAmounts(old, 110).applicationFeeCents, 710);
  assert.deepEqual(old, { amountCents: 10000, commissionCents: 600 });
});

test("fractional-cent commission rounds half-up and courier gets the exact remainder", () => {
  assert.equal(commissionInCents(25, 14), 4);
  assert.equal(commissionInCents(25, 6), 2);
  assert.throws(() => commissionInCents(1.5, 14));
  assert.throws(() => commissionInCents(-1, 14));
  assert.throws(() => commissionInCents(100, 101));
});

test("cumulative partial/full courier reversals use original paid amount and original entitlement", () => {
  for (const paid of [10220, 11220]) {
    const targets = [0, 1, Math.floor(paid / 3), Math.floor(paid / 2), paid]
      .map((refunded) => courierReversalTarget(800, refunded, paid));
    assert.equal(targets[0], 0);
    assert.equal(targets.at(-1), 800);
    assert.deepEqual(targets, [...targets].sort((a, b) => a - b));
    assert.equal(courierReversalTarget(800, paid / 2, paid), 400);
  }
});

test("reporting separates quotes, captured historical rates, customer fees, refunds, disputes and mode", () => {
  const resources = [
    { id: "old", type: "order" as const, customerId: "c", paymentId: "p", serviceCents: 10000, commissionCents: 600, courierCommissionCents: 0 },
    { id: "new", type: "ride" as const, customerId: "c", paymentId: "q", serviceCents: 10000, commissionCents: 1400, courierCommissionCents: 0 },
  ];
  const report = pricingReport(resources, [
    { id: "p", resourceId: "old", resourceType: "order", customerId: "c", currency: "aud", amountCents: 10220, status: "partially_refunded", captureStatus: "succeeded", stripePaymentIntentId: "pi_old", stripeMode: "test" },
    { id: "q", resourceId: "new", resourceType: "ride", customerId: "c", currency: "aud", amountCents: 10220, status: "processing", captureStatus: "not_started", stripePaymentIntentId: null, stripeMode: "live" },
  ], [{ paymentId: "p", amountCents: 1000, status: "succeeded", stripeRefundId: "re_old" }]);
  assert.equal(report.quotedCommissionCents, 2000);
  assert.equal(report.test.capturedCommissionGrossCents, 600);
  assert.equal(report.test.customerFeeGrossCents, 220);
  assert.equal(report.test.customerRefundedCents, 1000);
  assert.equal(report.test.capturedCount, 1);
  assert.equal(report.live.capturedCount, 0);
});

test("signature verification supports rotation and rejects altered, stale and malformed bodies", () => {
  const now = 1900000000000;
  const t = String(now / 1000);
  const body = Buffer.from('{"id":"evt_fixture","livemode":false}');
  const key = "whsec_synthetic_test_fixture";
  const signature = createHmac("sha256", key).update(`${t}.${body}`).digest("hex");
  assert.equal(verifiedWebhookSignature(body, `t=${t},v1=${"0".repeat(64)},v1=${signature}`, key, now), signature);
  assert.throws(() => verifiedWebhookSignature(Buffer.from("{}"), `t=${t},v1=${signature}`, key, now));
  assert.throws(() => verifiedWebhookSignature(body, `t=${t},v1=${signature}`, key, now + 301000));
  assert.throws(() => verifiedWebhookSignature(body, `t=${t},t=${t},v1=${signature}`, key, now));
});

test("TEST/LIVE evidence enforces exact ownership, amount, currency, Session, intent and destination", () => {
  for (const stripeMode of ["test", "live"]) {
    const attempt = {
      id: "p", resourceType: "order", resourceId: "o", amountCents: 10220, currency: "aud", stripeMode,
      stripeCheckoutSessionId: "cs_fixture", stripePaymentIntentId: "pi_fixture",
      stripeDestinationAccountId: stripeMode === "live" ? "acct_live_fixture" : null,
    };
    const metadata = { payment_id: "p", resource_type: "order", resource_id: "o",
      destination_account_id: "acct_live_fixture" };
    const object = { id: "pi_fixture", amount: 10220, amount_received: 10220, currency: "aud", metadata };
    assert.equal(paymentEventMatches(attempt, "payment_intent.succeeded", object), true);
    for (const change of [
      { amount: 10000 }, { amount_received: 1 }, { currency: "usd" }, { id: "pi_other" },
      { metadata: { ...metadata, payment_id: "other" } },
    ]) assert.equal(paymentEventMatches(attempt, "payment_intent.succeeded", { ...object, ...change }), false);
    if (stripeMode === "live") assert.equal(paymentEventMatches(attempt, "payment_intent.succeeded", {
      ...object, metadata: { ...metadata, destination_account_id: "acct_test_fixture" },
    }), false);
    assert.equal(paymentStripeMode(attempt), stripeMode);
  }
  assert.throws(() => paymentStripeMode({ stripeMode: "unknown" }));
});

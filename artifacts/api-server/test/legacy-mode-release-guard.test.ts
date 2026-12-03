import test from "node:test";
import assert from "node:assert/strict";
import { paymentStripeMode, paymentEventMatches } from "../src/lib/stripe-verification";
import { stripeAttemptModeMatches } from "../src/lib/stripe-live-eligibility";

test("unclassified historical modes never fall back to TEST", () => {
  for (const stripeMode of [null, undefined, "", "unknown", "TEST"]) {
    assert.throws(() => paymentStripeMode({ stripeMode }), /invalid Stripe environment/);
    assert.equal(stripeAttemptModeMatches(stripeMode, "test", false), false);
    assert.equal(stripeAttemptModeMatches(stripeMode, "live", true), false);
  }
});
test("explicit verified modes retain strict environment affinity", () => {
  assert.equal(paymentStripeMode({ stripeMode: "test" }), "test");
  assert.equal(paymentStripeMode({ stripeMode: "live" }), "live");
  assert.equal(stripeAttemptModeMatches("test", "test", false), true);
  assert.equal(stripeAttemptModeMatches("test", "live", true), false);
  assert.equal(stripeAttemptModeMatches("live", "test", false), false);
});
test("a well-formed TEST event cannot reconcile an unclassified attempt", () => {
  assert.equal(paymentEventMatches({
    id: "synthetic_unknown", resourceType: "order", resourceId: "synthetic_order",
    amountCents: 10000, currency: "aud", stripeMode: null,
    stripeCheckoutSessionId: "cs_synthetic", stripeDestinationAccountId: null,
    stripePaymentIntentId: null,
  }, "checkout.session.completed", {
    id: "cs_synthetic", livemode: false, amount_total: 10000, currency: "aud",
    metadata: { payment_id: "synthetic_unknown", resource_type: "order",
      resource_id: "synthetic_order" },
  }), false);
});

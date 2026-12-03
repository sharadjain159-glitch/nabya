import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { paymentEventFamily, paymentEventMatches } from "../src/lib/stripe-verification";

// B5: every Stripe event family has an explicit linkage policy; unknown
// families are rejected instead of being waved through.
const attempt = {
  id: "pay_1", resourceType: "order", resourceId: "order_1", amountCents: 3160,
  currency: "aud", stripeMode: "test", stripeCheckoutSessionId: "cs_1",
  stripePaymentIntentId: "pi_1", stripeDestinationAccountId: null,
};
const metadata = { payment_id: "pay_1", resource_type: "order", resource_id: "order_1" };
const session = { id: "cs_1", metadata, amount_total: 3160, currency: "aud" };
const intent = { id: "pi_1", metadata, amount: 3160, currency: "aud", amount_received: 3160 };

test("event families are classified explicitly", () => {
  assert.equal(paymentEventFamily("checkout.session.completed"), "checkout");
  assert.equal(paymentEventFamily("checkout.session.expired"), "checkout");
  assert.equal(paymentEventFamily("payment_intent.succeeded"), "intent");
  assert.equal(paymentEventFamily("payment_intent.payment_failed"), "intent");
  for (const type of ["charge.refunded", "refund.created", "refund.updated", "refund.failed"]) {
    assert.equal(paymentEventFamily(type), "refund", type);
  }
  for (const type of ["charge.dispute.created", "transfer.created", "charge.updated", "customer.created", "payout.paid", ""]) {
    assert.equal(paymentEventFamily(type), "unhandled", type);
  }
});

test("checkout and intent events must link to the attempt by metadata, id, amount and currency", () => {
  assert.equal(paymentEventMatches(attempt, "checkout.session.completed", session), true);
  assert.equal(paymentEventMatches(attempt, "payment_intent.succeeded", intent), true);
  assert.equal(paymentEventMatches(attempt, "checkout.session.completed", { ...session, id: "cs_other" }), false);
  assert.equal(paymentEventMatches(attempt, "payment_intent.succeeded", { ...intent, id: "pi_other" }), false);
  assert.equal(paymentEventMatches(attempt, "checkout.session.completed", { ...session, amount_total: 1 }), false);
  assert.equal(paymentEventMatches(attempt, "checkout.session.completed", { ...session, currency: "usd" }), false);
  assert.equal(paymentEventMatches(attempt, "payment_intent.succeeded", { ...intent, metadata: { ...metadata, payment_id: "x" } }), false);
  assert.equal(paymentEventMatches(attempt, "payment_intent.succeeded", { ...intent, amount_received: 1 }), false);
});

test("refund-family events are accepted here because refund reconciliation re-fetches and verifies them", () => {
  for (const type of ["charge.refunded", "refund.created", "refund.updated", "refund.failed"]) {
    assert.equal(paymentEventMatches(attempt, type, { id: "re_1" }), true, type);
  }
});

test("event types outside the explicit families never match", () => {
  for (const type of ["charge.dispute.created", "transfer.created", "charge.updated", "customer.created", "payout.paid"]) {
    assert.equal(paymentEventMatches(attempt, type, { id: "x", metadata }), false, type);
  }
});

test("a NULL or unknown stored mode never matches any family", () => {
  for (const mode of [null, undefined, "", "sandbox"]) {
    assert.equal(paymentEventMatches({ ...attempt, stripeMode: mode }, "refund.created", {}), false);
    assert.equal(paymentEventMatches({ ...attempt, stripeMode: mode }, "checkout.session.completed", session), false);
  }
});

test("LIVE attempts with a destination account also need matching destination metadata", () => {
  const live = { ...attempt, stripeMode: "live", stripeDestinationAccountId: "acct_dest" };
  assert.equal(paymentEventMatches(live, "payment_intent.succeeded", { ...intent, metadata: { ...metadata, destination_account_id: "acct_dest" } }), true);
  assert.equal(paymentEventMatches(live, "payment_intent.succeeded", { ...intent, metadata: { ...metadata, destination_account_id: "acct_other" } }), false);
  assert.equal(paymentEventMatches(live, "payment_intent.succeeded", intent), false);
});

test("unreachable webhook branches stay deleted", () => {
  const source = readFileSync(new URL("../src/lib/stripe-connect.ts", import.meta.url), "utf8");
  // charge.refunded is fully handled by reconcileOrderStripeRefunds above the old
  // block that trusted the event's amount_refunded.
  assert.doesNotMatch(source, /currentAttempt\.amountCents,\s*typeof eventObject\?\.amount_refunded/);
  assert.doesNotMatch(source, /stripe-event-refund:/);
  // payout.* is routed to recordConnectedBankPayout before the transfer branch.
  assert.doesNotMatch(source, /eventType === "payout\.failed"/);
  // charge.dispute.* returns from its own verified branch before status mapping.
  assert.doesNotMatch(source, /type === "charge\.dispute\.created"\) return/);
});

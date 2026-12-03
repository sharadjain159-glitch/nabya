import test from "node:test";
import assert from "node:assert/strict";
import { IsolatedStripeAccountingAdapter } from "../src/lib/isolated-stripe-accounting-adapter";

test("TEST-only read adapters validate mode, complete webhook isolation, owner allocation and parent-linked refunds", async () => {
  let published = true, live = false, wrongSubject = false;
  const adapter = new IsolatedStripeAccountingAdapter({ async get(path) {
    if (path === "/v1/account") return { id: "acct_isolated" };
    if (path === "/v1/balance") return { livemode: live };
    if (path.startsWith("/v1/webhook_endpoints")) return { has_more: false,
      data: [{ status: "enabled", url: published ? "https://nabya.com.au/api/stripe/webhook"
        : "https://synthetic-receiver.replit.dev/stripe-test-webhook" }] };
    if (path === "/v1/payment_intents/pi_synthetic") return { id: "pi_synthetic", livemode: live,
      currency: "aud", status: "succeeded", amount_received: 10220, application_fee_amount: 2220,
      transfer_data: { destination: "acct_synthetic" }, metadata: { nabya_subject_id: wrongSubject ? "other" : "synthetic-courier" } };
    if (path === "/v1/refunds/re_synthetic") return { id: "re_synthetic", currency: "aud",
      status: "succeeded", payment_intent: "pi_synthetic", amount: 10220 }; // deliberately no livemode
    throw new Error("Unexpected read path");
  } }, { isolatedAccountId: "acct_isolated", sharedAccountId: "acct_shared" });
  const expected = { subjectId: "synthetic-courier", accountId: "acct_synthetic", amount: 10220, applicationFee: 2220 };
  await assert.rejects(adapter.payment("pi_synthetic", expected), /isolated reader/);
  await assert.rejects(adapter.verifyIsolation(), /not isolated/);
  published = false;
  const readiness = await adapter.verifyIsolation();
  assert.equal(readiness.financialExecution, false);
  assert.equal(readiness.accountIdentityVerified, true);
  assert.equal(readiness.externalLifecycleReady, false);
  assert.equal((await adapter.payment("pi_synthetic", expected)).destinationCents, 8000);
  wrongSubject = true; await assert.rejects(adapter.payment("pi_synthetic", expected), /ownership/); wrongSubject = false;
  const refund = await adapter.refund("re_synthetic", { paymentReference: "pi_synthetic", amount: 10220 });
  assert.equal(refund.modeEvidence, "verified_test_parent_and_balance");
  assert.equal(refund.transferReversalVerified, false);
  live = true;
  await assert.rejects(adapter.refund("re_synthetic", { paymentReference: "pi_synthetic", amount: 10220 }), /ownership/);
  await assert.rejects(adapter.verifyIsolation(), /TEST balance/);
  await assert.rejects(adapter.payment("pi_synthetic", expected), /isolated reader/);
  await assert.rejects(new IsolatedStripeAccountingAdapter({ async get() { throw new Error("Must not request"); } })
    .verifyIsolation(), /account identities/);
  await assert.rejects(new IsolatedStripeAccountingAdapter({ async get() { throw new Error("Must not request"); } },
    { isolatedAccountId: "acct_shared", sharedAccountId: "acct_shared" }).verifyIsolation(), /account identities/);
  await assert.rejects(new IsolatedStripeAccountingAdapter({ async get() { return { id: "acct_shared" }; } },
    { isolatedAccountId: "acct_isolated", sharedAccountId: "acct_shared" }).verifyIsolation(), /account mismatch/);
});

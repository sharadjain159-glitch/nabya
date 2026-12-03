import { strict as assert } from "node:assert";
import { test } from "node:test";
import { getActiveStripeMode, stripeRequest } from "../src/lib/stripe-connect";

test("validated LIVE paths require production and isolated keys; TEST remains the default", async () => {
  const environment = process.env.NODE_ENV;
  const flag = process.env.NABYA_LIVE_PAYMENTS_ENABLED;
  const secret = process.env.STRIPE_SECRET_KEY;
  const liveSecret = process.env.STRIPE_LIVE_SECRET_KEY;
  const fetchOriginal = globalThis.fetch;
  let calls = 0;
  try {
    delete process.env.NABYA_LIVE_PAYMENTS_ENABLED;
    process.env.NODE_ENV = "production";
    assert.equal(getActiveStripeMode(), "test");
    process.env.NABYA_LIVE_PAYMENTS_ENABLED = "true";
    assert.equal(getActiveStripeMode(), "live");
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ id: "fixture", livemode: false }), { status: 200 });
    }) as typeof fetch;
    process.env.NODE_ENV = "development";
    await assert.rejects(stripeRequest("/v1/account", { mode: "live" }), { code: "live_payments_disabled" });
    assert.equal(calls, 0);
    process.env.NODE_ENV = "production";
    process.env.STRIPE_SECRET_KEY = "sk_live_fixture_not_a_secret";
    await assert.rejects(stripeRequest("/v1/account"), { code: "stripe_secret_key_invalid" });
    assert.equal(calls, 0);
    process.env.STRIPE_SECRET_KEY = "sk_test_fixture_not_a_secret";
    assert.equal((await stripeRequest("/v1/account")).livemode, false);
    assert.equal(calls, 1);
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ id: "wrong-mode", livemode: true }), {
        status: 200,
      });
    }) as typeof fetch;
    await assert.rejects(
      stripeRequest("/v1/account"),
      { code: "stripe_live_mode_disabled" },
    );
    assert.equal(calls, 2, "a TEST-key response carrying LIVE object mode is rejected");
    process.env.STRIPE_LIVE_SECRET_KEY = "sk_live_fixture_not_a_secret";
    delete process.env.NABYA_LIVE_PAYMENTS_ENABLED;
    assert.equal(getActiveStripeMode(), "test");
    assert.equal((await stripeRequest("/v1/account", { mode: "live" })).livemode, true,
      "persisted LIVE obligations can reconcile after new checkout mode changes");
  } finally {
    if (environment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = environment;
    if (flag === undefined) delete process.env.NABYA_LIVE_PAYMENTS_ENABLED;
    else process.env.NABYA_LIVE_PAYMENTS_ENABLED = flag;
    if (secret === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = secret;
    if (liveSecret === undefined) delete process.env.STRIPE_LIVE_SECRET_KEY;
    else process.env.STRIPE_LIVE_SECRET_KEY = liveSecret;
    globalThis.fetch = fetchOriginal;
  }
});

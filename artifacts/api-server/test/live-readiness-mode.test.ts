import test from "node:test";
import assert from "node:assert/strict";
import { isMarketplacePayoutReady, isMarketplacePayoutReadyForMode, isMarketplacePayoutReadyForCurrentMode } from "../src/lib/marketplace-readiness";

test("LIVE-only partners can discover and fulfil work without TEST account readiness", () => {
  const env = process.env.NODE_ENV, flag = process.env.NABYA_LIVE_PAYMENTS_ENABLED;
  const owner = { status: "active", stripeAccountId: null, stripeAccountStatus: "not_started", stripeChargesEnabled: false,
    stripePayoutsEnabled: false, stripeDetailsSubmitted: false, stripeLiveAccountId: "acct_live_fixture", stripeLiveAccountStatus: "active",
    stripeLiveChargesEnabled: true, stripeLivePayoutsEnabled: true, stripeLiveDetailsSubmitted: true };
  try {
    process.env.NODE_ENV = "production"; process.env.NABYA_LIVE_PAYMENTS_ENABLED = "true";
    assert.equal(isMarketplacePayoutReady(owner), false, "stored TEST financial operations keep explicit TEST qualification");
    assert.equal(isMarketplacePayoutReadyForMode(owner, "test"), false);
    assert.equal(isMarketplacePayoutReadyForCurrentMode(owner), true);
    assert.equal(isMarketplacePayoutReadyForMode({ ...owner, status: "suspended" }, "live"), false);
    assert.equal(isMarketplacePayoutReadyForMode({ ...owner, stripeLiveAccountId: null }, "live"), false);
  } finally {
    if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env;
    if (flag === undefined) delete process.env.NABYA_LIVE_PAYMENTS_ENABLED; else process.env.NABYA_LIVE_PAYMENTS_ENABLED = flag;
  }
});

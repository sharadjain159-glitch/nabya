import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  isLiveStripeRecipientReady,
  liveRecipientIneligibility,
  stripeAttemptModeMatches,
  stripeDestinationMatches,
  stripeModeMarkerMatches,
  type LiveRecipientEligibilityFacts,
} from "../src/lib/stripe-live-eligibility";

function providerFacts(): LiveRecipientEligibilityFacts {
  return {
    recipientType: "provider",
    resourceService: "food",
    owner: {
      status: "active",
      subjectId: "provider-live-1",
      clerkUserId: "owner-live-1",
      stripeLiveAccountId: "acct_live_recipient",
      stripeAccountId: "acct_test_recipient",
    },
    profile: { status: "active", kind: "food", isOpen: true },
    acquisitionLead: {
      stage: "active",
      category: "food",
      linkedClerkUserId: "owner-live-1",
      linkedProviderId: "provider-live-1",
      linkedDriverId: null,
    },
    latestReview: {
      decision: "approve",
      serviceScopes: ["food"],
      checklist: ["food_business_registration", "food_safety_supervision"],
      reason: "Current operational approval",
    },
    serviceLaunchStatus: "active",
    isServiceRestricted: false,
    hasCurrentRequiredCredentials: true,
    isHistoricalRecipient: false,
  };
}

function liveRecipientAccount() {
  return {
    id: "acct_live_recipient",
    livemode: true,
    identity: { country: "AU" },
    applied_configurations: ["recipient"],
    configuration: {
      recipient: {
        capabilities: {
          stripe_balance: {
            stripe_transfers: { status: "active" },
            payouts: { status: "active" },
          },
        },
      },
    },
    requirements: {
      currently_due: [],
      past_due: [],
    },
  };
}

test("Accounts V2 requirement entries are supported without treating V1-shaped fixtures as production proof", () => {
  const account = { ...liveRecipientAccount(), object: "v2.core.account",
    requirements: { entries: [], summary: {} } };
  assert.equal(isLiveStripeRecipientReady(account, account.id), true);
  for (const requirements of [null, {}, { entries: "unknown", summary: {} },
    { entries: [], summary: { minimum_deadline: { status: "past_due" } } },
    { entries: [{ minimum_deadline: { status: "currently_due" }, errors: [] }], summary: {} },
  ]) assert.equal(isLiveStripeRecipientReady({ ...account, requirements }, account.id), false);
  assert.equal(isLiveStripeRecipientReady({ ...account, closed: true }, account.id), false);
});

test("LIVE provider requires current ownership, approval, launch, restrictions and enrolled credentials", () => {
  assert.equal(liveRecipientIneligibility(providerFacts()), null);
  const ineligibleCases: Array<
    [string, (facts: LiveRecipientEligibilityFacts) => void]
  > = [
    ["inactive owner", (facts) => { facts.owner.status = "suspended"; }],
    ["missing LIVE account", (facts) => { facts.owner.stripeLiveAccountId = null; }],
    ["sandbox fallback account", (facts) => {
      facts.owner.stripeLiveAccountId = facts.owner.stripeAccountId;
    }],
    ["inactive profile", (facts) => { facts.profile!.status = "pending_review"; }],
    ["wrong service", (facts) => { facts.profile!.kind = "grocery"; }],
    ["closed provider", (facts) => { facts.profile!.isOpen = false; }],
    ["missing active owner link", (facts) => {
      facts.acquisitionLead!.linkedClerkUserId = "another-owner";
    }],
    ["wrong acquisition category", (facts) => {
      facts.acquisitionLead!.category = "grocery";
    }],
    ["rejected latest review", (facts) => {
      facts.latestReview!.decision = "reject";
    }],
    ["review lacks service scope", (facts) => {
      facts.latestReview!.serviceScopes = ["grocery"];
    }],
    ["TEST/DEMO review", (facts) => {
      facts.latestReview!.checklist = ["test_demo_provider_only"];
    }],
    ["service not launched", (facts) => { facts.serviceLaunchStatus = "draft"; }],
    ["current service restriction", (facts) => { facts.isServiceRestricted = true; }],
    ["missing current credentials", (facts) => {
      facts.hasCurrentRequiredCredentials = false;
    }],
    ["historical recipient", (facts) => { facts.isHistoricalRecipient = true; }],
  ];

  for (const [name, mutate] of ineligibleCases) {
    const facts = providerFacts();
    mutate(facts);
    assert.equal(
      liveRecipientIneligibility(facts),
      "live_recipient_not_eligible",
      name,
    );
  }
});

test("LIVE courier requires the explicit driver track and current service eligibility", () => {
  const facts = providerFacts();
  facts.recipientType = "courier";
  facts.resourceService = "parcel";
  facts.owner.subjectId = "driver-live-1";
  facts.profile = {
    status: "active",
    services: ["parcel"],
    available: true,
  };
  facts.acquisitionLead = {
    stage: "active",
    category: "parcel",
    linkedClerkUserId: "owner-live-1",
    linkedProviderId: null,
    linkedDriverId: "driver-live-1",
    driverEligibilityApprovedAt: new Date("2026-10-01T00:00:00Z"),
  };
  facts.latestReview = {
    decision: "approve",
    serviceScopes: ["parcel"],
    checklist: ["dangerous_goods_controls"],
    reason: "Current parcel courier approval",
  };
  assert.equal(liveRecipientIneligibility(facts), null);

  // One courier application can cover several explicitly reviewed services.
  const delivery = structuredClone(facts);
  delivery.resourceService = "food";
  delivery.profile!.services = ["food", "parcel"];
  delivery.latestReview!.serviceScopes = ["food", "parcel"];
  assert.equal(liveRecipientIneligibility(delivery), null);

  facts.acquisitionLead.driverEligibilityApprovedAt = null;
  assert.equal(
    liveRecipientIneligibility(facts),
    "live_recipient_not_eligible",
  );
  facts.acquisitionLead.driverEligibilityApprovedAt = new Date();
  facts.latestReview.checklist = ["sandbox_test_courier_only"];
  assert.equal(
    liveRecipientIneligibility(facts),
    "live_recipient_not_eligible",
  );
});

test("fresh Stripe account must be LIVE, the exact AU recipient, transferable, payable and unrestricted", () => {
  const ready = liveRecipientAccount();
  assert.equal(isLiveStripeRecipientReady(ready, "acct_live_recipient"), true);
  assert.equal(isLiveStripeRecipientReady(ready, "acct_live_other"), false);
  assert.equal(
    isLiveStripeRecipientReady({ ...ready, livemode: false }, "acct_live_recipient"),
    false,
  );
  const { livemode: _missingMarker, ...withoutMode } = ready;
  assert.equal(
    isLiveStripeRecipientReady(withoutMode, "acct_live_recipient"),
    false,
  );
  assert.equal(
    isLiveStripeRecipientReady(
      { ...ready, identity: { country: "US" } },
      "acct_live_recipient",
    ),
    false,
  );
  assert.equal(
    isLiveStripeRecipientReady(
      { ...ready, applied_configurations: [] },
      "acct_live_recipient",
    ),
    false,
  );
  assert.equal(
    isLiveStripeRecipientReady(
      {
        ...ready,
        configuration: {
          recipient: {
            capabilities: {
              stripe_balance: {
                stripe_transfers: { status: "pending" },
                payouts: { status: "active" },
              },
            },
          },
        },
      },
      "acct_live_recipient",
    ),
    false,
  );
  assert.equal(
    isLiveStripeRecipientReady(
      {
        ...ready,
        configuration: {
          recipient: {
            capabilities: {
              stripe_balance: {
                stripe_transfers: { status: "active" },
                payouts: { status: "pending" },
              },
            },
          },
        },
      },
      "acct_live_recipient",
    ),
    false,
  );
  assert.equal(
    isLiveStripeRecipientReady(
      {
        ...ready,
        requirements: { currently_due: ["company.tax_id"], past_due: [] },
      },
      "acct_live_recipient",
    ),
    false,
  );
  assert.equal(
    isLiveStripeRecipientReady(
      {
        ...ready,
        requirements: { currently_due: [], past_due: [], disabled_reason: "rejected" },
      },
      "acct_live_recipient",
    ),
    false,
  );
});

test("Stripe request, object and event mode markers never cross environments", () => {
  assert.equal(stripeModeMarkerMatches(false, "test"), true);
  assert.equal(stripeModeMarkerMatches(true, "live"), true);
  assert.equal(stripeModeMarkerMatches(true, "test"), false);
  assert.equal(stripeModeMarkerMatches(false, "live"), false);
  assert.equal(stripeModeMarkerMatches(undefined, "test"), false);
  assert.equal(stripeAttemptModeMatches("test", "test", false), true);
  assert.equal(stripeAttemptModeMatches("live", "live", true), true);
  assert.equal(stripeAttemptModeMatches("live", "test", false), false);
  assert.equal(stripeAttemptModeMatches("test", "test", true), false);
  assert.equal(stripeAttemptModeMatches("live", "live", undefined), false);
  assert.equal(stripeAttemptModeMatches("test", "test", undefined), true);
  assert.equal(stripeDestinationMatches("acct_live_recipient", "acct_live_recipient"), true);
  assert.equal(stripeDestinationMatches("acct_live_recipient", "acct_test_recipient"), false);
  assert.equal(stripeDestinationMatches("acct_live_recipient", undefined), false);
});

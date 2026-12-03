import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  MARKETPLACE_PHASE6_POLICY,
  isAustralianJurisdictionCode,
  normalizeTradeCategory,
  phase6RequirementsFor,
} from "../src/lib/marketplace-phase6-policy";

test("Phase 6 policy covers all eight services with service-scoped controls", () => {
  const services = [
    "food",
    "rides",
    "pharmacy",
    "grocery",
    "parcel",
    "laundry",
    "trades",
    "shopping",
  ] as const;
  for (const service of services) {
    const requirements = MARKETPLACE_PHASE6_POLICY[service].requirements;
    assert.ok(requirements.length > 0, `${service} has no Phase 6 requirements`);
    assert.ok(
      requirements.every((requirement) =>
        requirement.subjectTypes.every((subject) =>
          subject === "provider" || subject === "courier",
        ),
      ),
    );
  }
  assert.ok(
    phase6RequirementsFor("food", "provider").some(
      ({ id }) => id === "food_business_registration",
    ),
  );
  assert.equal(
    phase6RequirementsFor("food", "courier").some(
      ({ id }) => id === "food_business_registration",
    ),
    false,
  );
});

test("trade licensing is category-specific and jurisdiction-configurable", () => {
  assert.equal(normalizeTradeCategory("Electrician"), "electrical");
  assert.equal(normalizeTradeCategory("Plumber"), "plumbing");
  assert.equal(normalizeTradeCategory("Cleaner"), "cleaner");
  assert.equal(normalizeTradeCategory("Gardener"), "gardener");
  assert.equal(isAustralianJurisdictionCode("NSW"), true);
  assert.equal(isAustralianJurisdictionCode("New South Wales"), false);
  assert.equal(isAustralianJurisdictionCode("US"), false);
  const electrical = phase6RequirementsFor("trades", "provider", {
    tradeCategory: "Electrician",
    jurisdictionCode: "NSW",
  });
  assert.ok(electrical.some(({ id }) => id === "trade_licence"));
  assert.ok(
    electrical.find(({ id }) => id === "trade_licence")?.jurisdictionRequired,
  );
  const general = phase6RequirementsFor("trades", "provider", {
    tradeCategory: "gardening",
    jurisdictionCode: "NSW",
  });
  assert.equal(general.some(({ id }) => id === "trade_licence"), false);
});

test("rides policy includes driver and vehicle credential composition without pricing policy", async () => {
  const rides = MARKETPLACE_PHASE6_POLICY.rides.requirements.map(
    ({ id }) => id,
  );
  assert.deepEqual(rides, [
    "driver_licence",
    "passenger_transport_accreditation",
    "registration_ctp",
    "rideshare_insurance",
    "roadworthiness_inspection",
  ]);
  const rideSource = await readFile(
    new URL("../src/lib/ride-eligibility.ts", import.meta.url),
    "utf8",
  );
  assert.match(rideSource, /Vehicle is older than the Standard rolling age limit/);
  assert.match(rideSource, /Vehicle is older than the Premium rolling age limit/);
  assert.match(rideSource, /premiumClimateControl/);
  assert.doesNotMatch(rideSource, /commission|platform fee/i);
});

test("credential route keeps Phase 6 validation, admin lifecycle, and private projection boundaries", async () => {
  const routeSource = await readFile(
    new URL("../src/routes/marketplace.ts", import.meta.url),
    "utf8",
  );
  assert.match(routeSource, /validatePhase6Submission/);
  assert.match(routeSource, /privateMetadata\.tradeCategory/);
  assert.match(routeSource, /ownedCredentialScope/);
  assert.match(routeSource, /A Phase 6 credential replacement cannot downgrade/);
  assert.match(routeSource, /phase6RequirementsSatisfied/);
  assert.match(routeSource, /router\.patch\([\s\S]*admin\/credentials\/:id\/review/);
  const credentialSource = await readFile(
    new URL("../src/lib/marketplace-credentials.ts", import.meta.url),
    "utf8",
  );
  const publicProjection = credentialSource.match(
    /function publicCredentialProjection[\s\S]*?\n\}/,
  )?.[0] ?? "";
  assert.doesNotMatch(
    publicProjection,
    /credentialNumber|documentReference|privateReviewNotes|privateMetadata|insurancePolicyReference/,
  );
});
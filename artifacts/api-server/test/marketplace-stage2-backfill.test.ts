import assert from "node:assert/strict";
import { test } from "node:test";
import {
  historicalDriverProfiles,
  historicalProviderProfiles,
  isHistoricalDriverProfileId,
  isHistoricalProviderProfileId,
  planStage2Backfill,
  STAGE_2_CONFIRMATION,
} from "../src/lib/marketplace-stage2-backfill";

test("keeps audited historical profiles outside real activation", () => {
  assert.equal(isHistoricalProviderProfileId("rest-harbour"), true);
  assert.equal(isHistoricalProviderProfileId("provider-real-onboarding"), false);
  assert.equal(isHistoricalDriverProfileId("driver-maya"), true);
  assert.equal(isHistoricalDriverProfileId("driver-real-onboarding"), false);
});

test("plans the audited production Stage 2 backfill without inventing ownership", () => {
  const plan = planStage2Backfill({
    existingDriverProfileIds: [],
    existingProviderProfileIds: [],
    driverAccountIds: ["driver-maya"],
    providerAccountIds: ["rest-harbour"],
    orders: [
      { id: "order-maya", canonicalId: null, legacyId: "driver-maya" },
      { id: "order-liam", canonicalId: null, legacyId: "driver-liam" },
      { id: "order-unassigned", canonicalId: null, legacyId: null },
    ],
    rides: [{ id: "ride-ava", canonicalId: null, legacyId: "driver-ava" }],
    orderProviderIds: historicalProviderProfiles.map((row) => row.providerId),
  });

  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.createDriverProfileIds, historicalDriverProfiles.map((row) => row.driverId));
  assert.deepEqual(
    plan.createProviderProfileIds,
    historicalProviderProfiles.map((row) => row.providerId),
  );
  assert.deepEqual(plan.preserveDriverAccountIds, ["driver-maya"]);
  assert.deepEqual(plan.preserveProviderAccountIds, ["rest-harbour"]);
  assert.deepEqual(plan.orderIds, ["order-maya", "order-liam"]);
  assert.deepEqual(plan.rideIds, ["ride-ava"]);
  assert.equal(STAGE_2_CONFIRMATION, "APPLY NABYA STAGE 2");
});

test("refuses unaudited and conflicting assignment mappings", () => {
  const plan = planStage2Backfill({
    existingDriverProfileIds: [],
    existingProviderProfileIds: [],
    driverAccountIds: ["unknown-driver"],
    providerAccountIds: ["unknown-provider"],
    orders: [
      { id: "order-unknown", canonicalId: null, legacyId: "unknown-driver" },
      { id: "order-conflict", canonicalId: "driver-maya", legacyId: "driver-liam" },
    ],
    rides: [],
    orderProviderIds: ["unknown-provider"],
  });

  assert.equal(plan.blockers.length, 5);
  assert.ok(plan.blockers.every((blocker) => blocker.includes("unknown") || blocker.includes("conflicting")));
});
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  getPremiumQualityPolicy,
  meetsPremiumQualityThreshold,
} from "../src/lib/marketplace-phase5";

const routeSource = await readFile(
  new URL("../src/routes/phase5.ts", import.meta.url),
  "utf8",
);
const marketplaceSource = await readFile(
  new URL("../src/routes/marketplace.ts", import.meta.url),
  "utf8",
);
const helperSource = await readFile(
  new URL("../src/lib/marketplace-phase5.ts", import.meta.url),
  "utf8",
);
const rideEligibilitySource = await readFile(new URL("../src/lib/ride-recipient-eligibility.ts", import.meta.url), "utf8");
const schemaSource = await readFile(
  new URL("../../../lib/db/src/schema/marketplace-phase5.ts", import.meta.url),
  "utf8",
);

test("Phase 5 review contracts retain transaction, ownership, duplicate, and self-review guards", () => {
  assert.match(routeSource, /resolveOwnedTransaction/);
  assert.match(routeSource, /eq\(marketplaceOrders\.customerId, identity\.userId\)/);
  assert.match(routeSource, /eq\(marketplaceRides\.customerId, identity\.userId\)/);
  assert.match(routeSource, /Only a completed paid transaction can be reviewed/);
  assert.match(routeSource, /The selected subject did not fulfil this transaction/);
  assert.match(routeSource, /Self-reviews are not permitted/);
  assert.match(routeSource, /This transaction has already been reviewed/);
  assert.match(schemaSource, /uniqueIndex\("marketplace_reviews_transaction_unique"\)/);
  assert.match(
    schemaSource,
    /\.on\(\s*table\.transactionType,\s*table\.transactionId,\s*\)/s,
  );
});

test("Phase 5 public and operational projections do not expose private case or fraud details", () => {
  assert.match(routeSource, /function customerCaseProjection/);
  assert.doesNotMatch(
    routeSource.match(/function customerCaseProjection[\s\S]*?\n\}/)?.[0] ?? "",
    /privateDetails|internalNote|evidenceReferences/,
  );
  assert.match(routeSource, /router\.get\("\/operations\/cases"/);
  assert.match(routeSource, /eq\(marketplaceSupportCases\.providerId, identity\.providerId\)/);
  assert.match(routeSource, /eq\(marketplaceSupportCases\.driverId, identity\.driverId/);
  assert.match(routeSource, /router\.get\("\/admin\/fraud-signals"/);
});

test("support cases preserve 000-first guidance, severity, evidence, notes, and audit events", () => {
  assert.match(routeSource, /Call 000 first/);
  assert.match(routeSource, /emergencyGuidanceAcknowledged/);
  assert.match(schemaSource, /marketplace_support_case_events/);
  assert.match(schemaSource, /marketplace_support_case_notes/);
  assert.match(schemaSource, /evidenceReferences/);
  assert.match(schemaSource, /severity/);
});

test("Premium quality policy does not penalize drivers before sufficient review history", async () => {
  const policy = getPremiumQualityPolicy();
  assert.equal(policy.ratingThreshold, 4.8);
  assert.equal(policy.minimumCompletedReviews, 20);
  assert.equal(policy.enforced, true);
  assert.equal(await meetsPremiumQualityThreshold(`new-driver-${Date.now()}`), true);
});

test("service restrictions are enforced only against matching operational services", () => {
  assert.match(marketplaceSource, /isSubjectServiceRestricted\("driver", driver\.id, order\.kind\)/);
  assert.match(marketplaceSource, /import \{ isDriverEligibleForRide/);
  assert.match(rideEligibilitySource, /isSubjectServiceRestricted\("driver", driverId, "rides"\)/);
  assert.match(
    marketplaceSource,
    /isSubjectServiceRestricted\(\s*"provider",\s*provider\.id,\s*parsed\.data\.kind/s,
  );
  assert.match(helperSource, /eq\(marketplaceServiceRestrictions\.serviceType, serviceType\)/);
  assert.match(routeSource, /liftedAt/);
});

test("fraud signals remain advisory until an explicit admin restriction is recorded", () => {
  assert.match(schemaSource, /marketplace_fraud_signals/);
  assert.match(routeSource, /recordCaseRiskSignals/);
  assert.doesNotMatch(
    routeSource.match(/router\.post\("\/cases"[\s\S]*?\n\}\);/)?.[0] ?? "",
    /marketplaceServiceRestrictions/,
  );
  assert.match(routeSource, /router\.post\("\/admin\/restrictions"/);
  assert.match(routeSource, /router\.patch\("\/admin\/restrictions\/:restrictionId\/lift"/);
});

import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";
import app from "../src/app";
import {
  requestPrivateInsuranceUpload,
  seedPrivateInsuranceObjectForTest,
  validatePrivateInsuranceObject,
} from "../src/lib/private-insurance-storage";
import {
  historicalDriverProfiles,
  historicalProviderProfiles,
} from "../src/lib/marketplace-stage2-backfill";
import {
  canUseSeededProviderProfiles,
  isProductionVisibleOrder,
  isProductionVisibleRide,
} from "../src/routes/marketplace";
import {
  db,
  marketplaceDriverAccounts,
  marketplaceDriverProfiles,
  marketplaceDeliveryEngagements,
  marketplaceOrders,
  marketplaceOnboardingReviews,
  marketplaceProviderAccounts,
  marketplaceProviderProfiles,
  marketplaceRides,
  marketplaceTransactionLocations,
  marketplaceCurrentLiveTracking,
  marketplaceRideVehicleEligibility,
  marketplacePaymentAttempts,
  marketplacePaymentEvents,
  marketplacePaymentDisputes,
  marketplaceRefunds,
  marketplaceServiceReadiness,
  marketplaceWorkerComplianceProfiles,
  marketplaceWorkerComplianceRecords,
  marketplaceWorkerInsuranceAuditEvents,
  marketplaceWorkerInsuranceEvidence,
  marketplaceAcquisitionLeads,
  marketplaceCredentialAuditEvents,
  marketplaceCredentialRecords,
  pool,
} from "@workspace/db";
import { isCredentialServiceEligible } from "../src/lib/marketplace-credentials";
import { clearExpiredLiveTrackingPositions } from "../src/lib/live-tracking-retention";

type Json = Record<string, any> | any[];

const runId = randomUUID().replaceAll("-", "");
const usedTestUserIds = new Set<string>();
const testUserId = (name: string) => {
  const userId = `marketplace-it-${runId}-${name}`;
  usedTestUserIds.add(userId);
  return userId;
};
const createdOrderIds: string[] = [];
const createdRideIds: string[] = [];
const createdDriverProfileIds: string[] = [];
const createdProviderProfileIds: string[] = [];
const createdAcquisitionLeadIds: string[] = [];
const createdPaymentAttemptIds: string[] = [];
const createdPhase3CredentialIds: string[] = [];
const createdEligibilityDriverIds: string[] = [];

const providerReviewChecks: Record<string, string[]> = {
  food: ["business_identity_verified", "contact_verified", "service_area_verified", "offerings_verified", "food_business_registration_verified", "food_safety_verified"],
  pharmacy: ["business_identity_verified", "contact_verified", "service_area_verified", "offerings_verified", "pharmacy_licence_verified", "pharmacist_registration_verified", "pharmacy_otc_scope_verified", "pharmacy_insurance_verified"],
  grocery: ["business_identity_verified", "contact_verified", "service_area_verified", "offerings_verified", "food_business_registration_verified", "food_safety_verified"],
  parcel: ["business_identity_verified", "contact_verified", "service_area_verified", "offerings_verified", "parcel_prohibited_goods_controls_verified", "parcel_insurance_verified"],
  laundry: ["business_identity_verified", "contact_verified", "service_area_verified", "offerings_verified", "laundry_premises_safety_verified", "laundry_custody_policy_verified"],
  trades: ["business_identity_verified", "contact_verified", "service_area_verified", "offerings_verified", "trade_licence_verified", "trade_insurance_verified"],
  shopping: ["business_identity_verified", "contact_verified", "service_area_verified", "offerings_verified", "shopping_restricted_goods_controls_verified", "shopping_returns_policy_verified"],
};

const courierCommonChecks = ["identity_verified", "driver_licence_verified", "vehicle_registration_verified", "transport_requirements_verified", "courier_insurance_verified"];
const courierServiceChecks: Record<string, string[]> = {
  food: ["safe_goods_handling_verified"],
  pharmacy: ["safe_goods_handling_verified", "pharmacy_delivery_protocol_verified"],
  grocery: ["safe_goods_handling_verified"],
  parcel: ["dangerous_goods_controls_verified"],
  laundry: ["laundry_custody_controls_verified"],
  shopping: ["shopping_restricted_goods_controls_verified"],
  rides: ["rideshare_accreditation_verified", "rides_vehicle_inspection_verified", "rides_ctp_verified", "rideshare_insurance_verified"],
};

function approvedProviderReview(kind: string) {
  const checklist = providerReviewChecks[kind] ?? [];
  return {
    decision: "approve",
    reason: `Verified ${kind} production onboarding requirements.`,
    checklist,
    evidenceReferences: checklist.map((check) => ({
      check,
      reference: `TEST-${kind}-${check}`,
      jurisdiction: "NSW",
      expiresAt: "2035-12-31",
    })),
  };
}

function approvedCourierReview(services: string[]) {
  const checklist = [...new Set([
    ...courierCommonChecks,
    ...services.flatMap((service) => courierServiceChecks[service] ?? []),
  ])];
  return {
    decision: "approve",
    reason: "Verified courier production onboarding requirements.",
    checklist,
    evidenceReferences: checklist.map((check) => ({
      check,
      reference: `TEST-courier-${check}`,
      jurisdiction: "NSW",
      expiresAt: "2035-12-31",
    })),
  };
}
let server: Server;
let baseUrl = "";
let originalCommission = 6;
let lifecycleDriverId = "";

async function request<T extends Json>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      "x-test-user-id": "lifecycle-customer",
      ...(options.headers ?? {}),
    },
  });
  const body = (await response.json()) as T;
  assert.equal(
    response.ok,
    true,
    `${options.method ?? "GET"} ${path} returned ${response.status}: ${JSON.stringify(body)}`,
  );
  return body;
}

async function activateTestPayment(
  resourceType: "order" | "ride",
  resourceId: string,
  customerId: string,
  label: string,
) {
  const checkout = await request<{
    attempt: { id: string };
  }>("/api/test/payments/checkout", {
    ...json({ resourceType, resourceId, idempotencyKey: `${runId}-${label}`, outcome: "success" }),
    ...testAuth(customerId),
  });
  assert.ok(checkout.attempt.id);
  createdPaymentAttemptIds.push(checkout.attempt.id);
}

async function listen() {
  server = createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function close() {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  await pool.end();
}

function json(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function patchJson(body: unknown): RequestInit {
  return {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

test("validates only uploaded private insurance objects in the authenticated worker namespace", async () => {
  const workerA = testUserId("insurance-worker-a");
  const workerB = testUserId("insurance-worker-b");
  const missing = await requestPrivateInsuranceUpload(workerA);
  const missingResult = await validatePrivateInsuranceObject(workerA, missing.objectPath, {
    contentType: "application/pdf",
    sizeBytes: 42,
  });
  assert.equal(missingResult.ok, false);

  const crossWorker = await requestPrivateInsuranceUpload(workerB);
  seedPrivateInsuranceObjectForTest(workerB, crossWorker.objectPath, {
    contentType: "application/pdf",
    sizeBytes: 42,
  });
  const crossWorkerResult = await validatePrivateInsuranceObject(workerA, crossWorker.objectPath, {
    contentType: "application/pdf",
    sizeBytes: 42,
  });
  assert.equal(crossWorkerResult.ok, false);

  const valid = await requestPrivateInsuranceUpload(workerA);
  seedPrivateInsuranceObjectForTest(workerA, valid.objectPath, {
    contentType: "application/pdf",
    sizeBytes: 42,
  });
  const validResult = await validatePrivateInsuranceObject(workerA, valid.objectPath, {
    contentType: "application/pdf",
    sizeBytes: 42,
  });
  assert.equal(validResult.ok, true);
});

test("keeps the Stage 2 operation admin-only, dry-run by default, and confirmation-gated", async () => {
  const unauthenticated = await fetch(`${baseUrl}/api/admin/backfills/stage-2`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(unauthenticated.status, 401);

  const customer = await fetch(`${baseUrl}/api/admin/backfills/stage-2`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-test-user-id": testUserId("stage2-customer"),
      "x-test-role": "customer",
    },
    body: "{}",
  });
  assert.equal(customer.status, 404);

  const dryRun = await fetch(`${baseUrl}/api/admin/backfills/stage-2`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-test-user-id": testUserId("stage2-admin"),
      "x-test-role": "admin",
    },
    body: "{}",
  });
  assert.ok([200, 409].includes(dryRun.status));
  const dryRunBody = (await dryRun.json()) as {
    mode: string;
    applied: boolean;
  };
  assert.equal(dryRunBody.mode, "dry-run");
  assert.equal(dryRunBody.applied, false);

  const unconfirmedApply = await fetch(`${baseUrl}/api/admin/backfills/stage-2`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-test-user-id": testUserId("stage2-admin"),
      "x-test-role": "admin",
    },
    body: JSON.stringify({ apply: true }),
  });
  assert.equal(unconfirmedApply.status, 400);
});

test("allows public address lookup while keeping marketplace data protected", async () => {
  // Exercise the HTTP/parser/auth boundary against deterministic provider responses.
  // Real ArcGIS/OSRM availability is an operational check, not an API unit-test oracle.
  const priorFetch = globalThis.fetch;
  let routingAvailable = true;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "geocode.arcgis.com") return new Response(JSON.stringify({candidates: [{
      address: "12 Collett Parade, Parramatta, Sydney, New South Wales, 2150", score: 100,
      location: {x: 151.02336643777, y: -33.805638041257},
      attributes: {Addr_type: "PointAddress", StAddr: "12 Collett Parade", City: "Sydney", RegionAbbr: "NSW", Postal: "2150"},
    }]}), {status: 200});
    if (url.hostname === "router.project-osrm.org") return new Response(JSON.stringify({code: "Ok", routes: [{
      distance: 161000, duration: 7200, geometry: {type: "LineString", coordinates: [[151.02336643777,-33.805638041257],[151.4,-33.4],[151.691682316219,-32.981235996346]]},
    }]}), {status: routingAvailable ? 200 : 503});
    if (["127.0.0.1", "localhost"].includes(url.hostname)) return priorFetch(input, init);
    throw new Error(`Unexpected external provider in local location regression: ${url.hostname}`);
  };
  try {
  const response = await fetch(
    `${baseUrl}/api/location/search?q=${encodeURIComponent(
      "12 Collett Parade, Parramatta NSW 2150",
    )}&limit=3`,
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    query: string;
    suggestions: Array<Record<string, unknown>>;
  };
  assert.equal(body.query, "12 Collett Parade, Parramatta NSW 2150");
  assert.ok(body.suggestions.length > 0);
  assert.equal(body.suggestions[0]?.confidence, "high");
  assert.equal(body.suggestions[0]?.matchType, "street_address");
  assert.equal(body.suggestions[0]?.provider, "arcgis");
  assert.deepEqual(
    Object.keys(body.suggestions[0] ?? {}).sort(),
    [
      "address",
      "confidence",
      "jurisdictionCode",
      "latitude",
      "longitude",
      "matchType",
      "provider",
      "source",
    ].sort(),
  );

  const protectedOrders = await fetch(`${baseUrl}/api/orders`);
  assert.equal(protectedOrders.status, 401);
  const protectedGeocode = await fetch(`${baseUrl}/api/location/geocode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address: "12 Collett Parade, Parramatta NSW 2150" }),
  });
  assert.equal(protectedGeocode.status, 401);

  const routeResponse = await fetch(`${baseUrl}/api/location/route`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      from: {
        latitude: -33.805638041257,
        longitude: 151.02336643777,
        jurisdictionCode: "NSW",
      },
      to: {
        latitude: -32.981235996346,
        longitude: 151.691682316219,
        jurisdictionCode: "NSW",
      },
    }),
  });
  assert.equal(routeResponse.status, 200);
  const route = (await routeResponse.json()) as {
    provider: string;
    distanceMeters: number;
    durationSeconds: number;
    geometry: { type: string; coordinates: number[][] } | null;
    standardFare: number;
    premiumFare: number;
    premiumMultiplier: number;
  };
  assert.equal(route.provider, "osrm");
  assert.ok(route.distanceMeters > 100_000);
  assert.ok(route.durationSeconds > 0);
  assert.equal(route.geometry?.type, "LineString");
  assert.ok((route.geometry?.coordinates.length ?? 0) > 2);
  assert.equal(route.premiumMultiplier, 1.5);
  assert.equal(route.premiumFare, Math.round(route.standardFare * 150) / 100);
  routingAvailable = false;
  const unavailable = await fetch(`${baseUrl}/api/location/route`, {
    method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({
      from: {latitude: -33.805638041257, longitude: 151.02336643777, jurisdictionCode: "NSW"},
      to: {latitude: -32.981235996346, longitude: 151.691682316219, jurisdictionCode: "NSW"},
    }),
  });
  assert.equal(unavailable.status, 503);
  const unavailableBody = await unavailable.json();
  assert.match(unavailableBody.error, /unavailable/i);
  assert.equal(unavailableBody.standardFare, undefined);
  } finally { globalThis.fetch = priorFetch; }
});

test("keeps all eight service launch states independent and admin-only", async () => {
  const existing = await db.select().from(marketplaceServiceReadiness);
  try {
    const customer = await fetch(`${baseUrl}/api/admin/service-readiness`, {
      ...testAuth("readiness-customer", "customer"),
    });
    assert.equal(customer.status, 404);

    const initial = await request<{
      services: Array<{ service: string; status: string }>;
      statuses: string[];
    }>("/api/admin/service-readiness", testAuth("readiness-admin", "admin"));
    assert.deepEqual(
      initial.services.map(({ service }) => service),
      [
        "food",
        "rides",
        "pharmacy",
        "grocery",
        "parcel",
        "laundry",
        "trades",
        "shopping",
      ],
    );
    assert.equal(initial.services.every(({ status }) => status === "draft"), true);
    assert.deepEqual(initial.statuses, [
      "draft",
      "compliance_review",
      "ready",
      "live",
    ]);

    const updated = await request<{
      service: string;
      status: string;
      reviewNotes: string | null;
    }>("/api/admin/service-readiness/food", {
      ...patchJson({
        status: "ready",
        reviewNotes: "Technical readiness reviewed; not activated for live payments.",
      }),
      ...testAuth("readiness-admin", "admin"),
    });
    assert.equal(updated.service, "food");
    assert.equal(updated.status, "ready");

    const after = await request<{
      services: Array<{ service: string; status: string }>;
    }>("/api/admin/service-readiness", testAuth("readiness-admin", "admin"));
    assert.equal(
      after.services.find(({ service }) => service === "food")?.status,
      "ready",
    );
    assert.equal(
      after.services.find(({ service }) => service === "rides")?.status,
      "draft",
    );

    const bootstrapAfter = await request<{ commission: number }>("/api/bootstrap");
    assert.equal(bootstrapAfter.commission, originalCommission);
  } finally {
    await db.delete(marketplaceServiceReadiness);
    if (existing.length) {
      await db.insert(marketplaceServiceReadiness).values(existing);
    }
  }
});

function testAuth(
  userId: string,
  role: "customer" | "provider" | "driver" | "admin" = "customer",
  providerId?: string,
): RequestInit {
  return {
    headers: {
      "x-test-user-id": testUserId(userId),
      "x-test-role": role,
      ...(providerId ? { "x-test-provider-id": providerId } : {}),
    },
  };
}

before(async () => {
  await listen();
  const bootstrap = await request<{
    commission: number;
    restaurants: Array<{ id: string; name: string; deliveryFee: number }>;
    pharmacies: Array<{ id: string; name: string; deliveryFee: number }>;
    marketplaceProviders: Array<{
      id: string;
      name: string;
      kind: string;
      deliveryFee: number;
    }>;
    menu: Array<{ id: string; name: string; price: number }>;
    products: Array<{ id: string; name: string; price: number }>;
    marketplaceItems: Array<{
      id: string;
      name: string;
      kind: string;
      providerId: string;
      price: number;
    }>;
  }>("/api/bootstrap");
  originalCommission = bootstrap.commission;
});

after(async () => {
  // Immutable review fixtures outlive their temporary profiles unless explicitly scoped out.
  // Only this run's synthetic actors are removed; historical/admin reviews remain untouched.
  if (usedTestUserIds.size) {
    await db.delete(marketplaceOnboardingReviews)
      .where(inArray(marketplaceOnboardingReviews.reviewerClerkUserId, [...usedTestUserIds]));
  }
  if (createdAcquisitionLeadIds.length) {
    await db.delete(marketplaceAcquisitionLeads).where(inArray(marketplaceAcquisitionLeads.id, createdAcquisitionLeadIds));
  }
  const phase3Credentials = await db
    .select({ id: marketplaceCredentialRecords.id })
    .from(marketplaceCredentialRecords)
    .where(
      inArray(marketplaceCredentialRecords.accountUserId, [...usedTestUserIds]),
    );
  const phase3CredentialIds = [
    ...new Set([
      ...createdPhase3CredentialIds,
      ...phase3Credentials.map(({ id }) => id),
    ]),
  ];
  if (phase3CredentialIds.length) {
    await db
      .delete(marketplaceCredentialAuditEvents)
      .where(inArray(marketplaceCredentialAuditEvents.credentialId, phase3CredentialIds));
    await db
      .delete(marketplaceCredentialRecords)
      .where(inArray(marketplaceCredentialRecords.id, phase3CredentialIds));
  }
  if (createdOrderIds.length) {
    if (createdPaymentAttemptIds.length) {
      await db.delete(marketplacePaymentEvents).where(inArray(marketplacePaymentEvents.paymentId, createdPaymentAttemptIds));
      await db.delete(marketplaceRefunds).where(inArray(marketplaceRefunds.paymentId, createdPaymentAttemptIds));
      await db.delete(marketplacePaymentDisputes).where(inArray(marketplacePaymentDisputes.paymentId, createdPaymentAttemptIds));
      await db.delete(marketplacePaymentAttempts).where(inArray(marketplacePaymentAttempts.id, createdPaymentAttemptIds));
    }
    await db
      .delete(marketplaceDeliveryEngagements)
      .where(inArray(marketplaceDeliveryEngagements.orderId, createdOrderIds));
    await db
      .delete(marketplaceCurrentLiveTracking)
      .where(inArray(marketplaceCurrentLiveTracking.resourceId, createdOrderIds));
    await db
      .delete(marketplaceTransactionLocations)
      .where(inArray(marketplaceTransactionLocations.resourceId, createdOrderIds));
    await db
      .delete(marketplaceOrders)
      .where(inArray(marketplaceOrders.id, createdOrderIds));
  }
  if (!createdOrderIds.length && createdPaymentAttemptIds.length) {
    await db.delete(marketplacePaymentEvents).where(inArray(marketplacePaymentEvents.paymentId, createdPaymentAttemptIds));
    await db.delete(marketplaceRefunds).where(inArray(marketplaceRefunds.paymentId, createdPaymentAttemptIds));
    await db.delete(marketplacePaymentDisputes).where(inArray(marketplacePaymentDisputes.paymentId, createdPaymentAttemptIds));
    await db.delete(marketplacePaymentAttempts).where(inArray(marketplacePaymentAttempts.id, createdPaymentAttemptIds));
  }
  if (createdRideIds.length) {
    await db
      .delete(marketplaceCurrentLiveTracking)
      .where(inArray(marketplaceCurrentLiveTracking.resourceId, createdRideIds));
    await db
      .delete(marketplaceTransactionLocations)
      .where(inArray(marketplaceTransactionLocations.resourceId, createdRideIds));
    await db
      .delete(marketplaceRides)
      .where(inArray(marketplaceRides.id, createdRideIds));
  }
  if (createdEligibilityDriverIds.length) {
    await db
      .delete(marketplaceRideVehicleEligibility)
      .where(
        inArray(
          marketplaceRideVehicleEligibility.driverId,
          createdEligibilityDriverIds,
        ),
      );
  }
  const reviewedSubjectIds = [
    ...createdProviderProfileIds,
    ...createdDriverProfileIds,
  ];
  if (reviewedSubjectIds.length) {
    await db
      .delete(marketplaceOnboardingReviews)
      .where(inArray(marketplaceOnboardingReviews.subjectId, reviewedSubjectIds));
  }
  const ownedProviderAccounts = await db
    .select({ providerId: marketplaceProviderAccounts.providerId })
    .from(marketplaceProviderAccounts)
    .where(
      inArray(
        marketplaceProviderAccounts.clerkUserId,
        [...usedTestUserIds],
      ),
    );
  if (ownedProviderAccounts.length) {
    await db
      .delete(marketplaceProviderAccounts)
      .where(
        inArray(marketplaceProviderAccounts.clerkUserId, [...usedTestUserIds]),
      );
    await db
      .delete(marketplaceProviderProfiles)
      .where(
        inArray(
          marketplaceProviderProfiles.providerId,
          ownedProviderAccounts.map(({ providerId }) => providerId),
        ),
      );
  }
  if (createdProviderProfileIds.length) {
    await db
      .delete(marketplaceProviderProfiles)
      .where(
        inArray(marketplaceProviderProfiles.providerId, createdProviderProfileIds),
      );
  }
  const ownedDriverAccounts = await db
    .select({ driverId: marketplaceDriverAccounts.driverId })
    .from(marketplaceDriverAccounts)
    .where(
      inArray(
        marketplaceDriverAccounts.clerkUserId,
        [...usedTestUserIds],
      ),
    );
  if (ownedDriverAccounts.length) {
    const driverIds = ownedDriverAccounts.map(({ driverId }) => driverId);
    await db
      .delete(marketplaceWorkerInsuranceAuditEvents)
      .where(inArray(marketplaceWorkerInsuranceAuditEvents.driverId, driverIds));
    await db
      .delete(marketplaceWorkerInsuranceEvidence)
      .where(inArray(marketplaceWorkerInsuranceEvidence.driverId, driverIds));
    await db
      .delete(marketplaceDeliveryEngagements)
      .where(inArray(marketplaceDeliveryEngagements.driverId, driverIds));
    await db
      .delete(marketplaceWorkerComplianceRecords)
      .where(inArray(marketplaceWorkerComplianceRecords.driverId, driverIds));
    await db
      .delete(marketplaceWorkerComplianceProfiles)
      .where(inArray(marketplaceWorkerComplianceProfiles.driverId, driverIds));
    await db
      .delete(marketplaceDriverAccounts)
      .where(
        inArray(marketplaceDriverAccounts.clerkUserId, [...usedTestUserIds]),
      );
    await db
      .delete(marketplaceDriverProfiles)
      .where(
        inArray(
          marketplaceDriverProfiles.driverId,
          ownedDriverAccounts.map(({ driverId }) => driverId),
        ),
      );
  }
  if (createdDriverProfileIds.length) {
    await db
      .delete(marketplaceDriverProfiles)
      .where(inArray(marketplaceDriverProfiles.driverId, createdDriverProfileIds));
  }
  await close();
});

async function claimProvider(userId: string, providerId: string) {
  return request<{
    provider: { id: string; name: string; kind: string } | null;
    availableProviders: Array<{ id: string }>;
  }>("/api/provider/account", {
    ...json({ providerId }),
    ...testAuth(userId),
  });
}

async function createProviderFixture(
  label: string,
  kind = "food",
  category = "Test",
) {
  const providerId = `provider-${runId}-${label}`;
  await db.insert(marketplaceProviderProfiles).values({
    providerId,
    name: `Integration provider ${label}`,
    kind,
    serviceArea: "Sydney test area",
    contactEmail: `${label}-${runId}@example.test`,
    contactPhone: "0400000000",
    isOpen: true,
    services: [category],
    offerings: [{
      name: kind === "parcel" ? "Small Parcel Delivery" : `Integration ${label} offering`,
      description: "Run-isolated integration fixture",
      category,
      price: 12,
    }],
    pharmacyComplianceAcknowledged: kind === "pharmacy",
    professionalCategory: kind === "trades" ? category : null,
    status: "active",
  });
  createdProviderProfileIds.push(providerId);
  return providerId;
}

async function provisionProviderFixture(
  userId: string,
  kind = "food",
  category = "Test",
) {
  const clerkUserId = testUserId(userId);
  const [existing] = await db
    .select({ providerId: marketplaceProviderAccounts.providerId })
    .from(marketplaceProviderAccounts)
    .where(eq(marketplaceProviderAccounts.clerkUserId, clerkUserId));
  if (existing) return existing.providerId;
  const providerId = await createProviderFixture(userId, kind, category);
  await db.insert(marketplaceProviderAccounts).values({
    clerkUserId,
    providerId,
    status: "active",
    stripeAccountId: `acct_test_${runId}_${userId}`,
    stripeAccountStatus: "active",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
  });
  const leadId = `lead-${runId}-provider-${userId}`;
  await db.insert(marketplaceAcquisitionLeads).values({
    id: leadId,
    category: kind,
    stage: "active",
    source: "integration_fixture",
    businessName: `Integration provider ${userId}`,
    normalizedName: `integration provider ${userId}`,
    linkedClerkUserId: clerkUserId,
    linkedProviderId: providerId,
  });
  createdAcquisitionLeadIds.push(leadId);
  return providerId;
}

async function claimDriver(userId: string, driverId: string) {
  return request<{
    driver: { id: string; name: string; services: string[] } | null;
    availableDrivers: Array<{ id: string }>;
  }>("/api/driver/account", {
    ...json({ driverId }),
    ...testAuth(userId),
  });
}

async function createDriverFixture(
  label: string,
  services: string[],
  available = true,
) {
  const driverId = `driver-${runId}-${label}`;
  await db.insert(marketplaceDriverProfiles).values({
    driverId,
    name: `Integration courier ${label}`,
    serviceArea: "Sydney test area",
    contactEmail: `${label}-${runId}@example.test`,
    contactPhone: "0400000000",
    vehicle: "Integration test vehicle",
    registration: `IT-${runId.slice(0, 12)}-${label}`.slice(0, 64),
    services,
    available,
    transportRequirementsAcknowledged: true,
    status: "active",
  });
  createdDriverProfileIds.push(driverId);
  return driverId;
}

async function provisionDriverFixture(
  userId: string,
  services: string[],
  available = true,
) {
  const clerkUserId = testUserId(userId);
  const [existing] = await db
    .select({ driverId: marketplaceDriverAccounts.driverId })
    .from(marketplaceDriverAccounts)
    .where(eq(marketplaceDriverAccounts.clerkUserId, clerkUserId));
  if (existing) return existing.driverId;
  const driverId = await createDriverFixture(userId, services, available);
  await db.insert(marketplaceDriverAccounts).values({
    clerkUserId,
    driverId,
    status: "active",
    stripeAccountId: `acct_test_${runId}_${userId}`,
    stripeAccountStatus: "active",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
  });
  const leadId = `lead-${runId}-driver-${userId}`;
  await db.insert(marketplaceAcquisitionLeads).values({
    id: leadId,
    category: "rides",
    stage: "active",
    source: "integration_fixture",
    businessName: `Integration courier ${userId}`,
    normalizedName: `integration courier ${userId}`,
    linkedClerkUserId: clerkUserId,
    linkedDriverId: driverId,
  });
  createdAcquisitionLeadIds.push(leadId);
  return driverId;
}

async function createTrackingOrderFixture(input: {
  label: string;
  customerId: string;
  driverId?: string | null;
  status?: string;
}) {
  const id = `NBY-TRACK-${runId}-${input.label}`;
  await db.insert(marketplaceOrders).values({
    id,
    kind: "parcel",
    customerId: input.customerId,
    providerId: `provider-tracking-${runId}`,
    providerName: "Tracking fixture provider",
    items: {
      items: [{ id: "tracking-item", name: "Tracking fixture", quantity: 1, price: 10 }],
      metadata: {
        pickupAddress: "1 Tracking Street, Sydney NSW",
        deliveryAddress: "2 Tracking Street, Sydney NSW",
      },
    },
    address: "2 Tracking Street, Sydney NSW",
    subtotal: "10",
    deliveryFee: "5",
    total: "15",
    commission: "0.60",
    providerEarnings: "9.40",
    driverEarnings: "4",
    status: input.status ?? "ready",
    driverId: input.driverId ?? null,
    driver: input.driverId
      ? {
          id: input.driverId,
          firstName: "Tracking",
          name: "Tracking Fixture",
          rating: 5,
          vehicle: "Test vehicle",
          eta: "1 min",
        }
      : null,
    paymentStatus: "paid",
  });
  createdOrderIds.push(id);
  return id;
}

async function markAccountStripeReady(userId: string, role: "provider" | "driver") {
  const table = role === "provider" ? marketplaceProviderAccounts : marketplaceDriverAccounts;
  await db.update(table).set({
    stripeAccountId: `acct_ready_${runId}_${userId}`,
    stripeAccountStatus: "active",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
  }).where(eq(table.clerkUserId, testUserId(userId)));
}

async function moveLinkedLeadToUnderReview(userId: string) {
  await db.update(marketplaceAcquisitionLeads).set({ stage: "under_review", updatedAt: new Date() })
    .where(eq(marketplaceAcquisitionLeads.linkedClerkUserId, testUserId(userId)));
}

async function inviteApprovedDriver(userId: string, category: string) {
  const leadId = `acq-driver-${userId}-${runId}`;
  createdAcquisitionLeadIds.push(leadId);
  await db.insert(marketplaceAcquisitionLeads).values({
    id: leadId,
    category,
    stage: "application_started",
    source: "test_fixture",
    businessName: `Driver applicant ${userId}`,
    normalizedName: `driver applicant ${userId}-${runId}`,
    linkedClerkUserId: testUserId(userId),
    driverEligibilityApprovedAt: new Date(),
  });
}

test("rejects untrusted credentialed browser origins", async () => {
  const rejected = await fetch(`${baseUrl}/api/bootstrap`, {
    headers: { origin: "https://evil.example" },
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.headers.get("access-control-allow-origin"), null);
  assert.equal(rejected.headers.get("access-control-allow-credentials"), null);

  const allowed = await fetch(`${baseUrl}/api/bootstrap`, {
    headers: { origin: "http://127.0.0.1:4173" },
  });
  assert.equal(
    allowed.headers.get("access-control-allow-origin"),
    "http://127.0.0.1:4173",
  );
});

test(
  "protects all eight marketplace handoffs from creation through reporting",
  async () => {
    const beforeSummary = await request<{
      categoryCounts: Record<string, number>;
      totalTransactions: number;
      grossMarketplaceValue: number;
      commissionEarned: number;
      activeRequests: number;
      completedTransactions: number;
    }>("/api/dashboard/summary", testAuth("lifecycle-admin", "admin"));
    let bootstrap = await request<{
      restaurants: Array<{ id: string; name: string; deliveryFee: number }>;
      pharmacies: Array<{ id: string; name: string; deliveryFee: number }>;
      marketplaceProviders: Array<{
        id: string;
        name: string;
        kind: string;
        deliveryFee: number;
      }>;
      menu: Array<{ id: string; restaurantId: string; name: string; price: number }>;
      products: Array<{ id: string; name: string; price: number; pharmacyId?: string }>;
      marketplaceItems: Array<{
        id: string;
        name: string;
        kind: string;
        providerId: string;
        category: string;
        price: number;
      }>;
    }>("/api/bootstrap");
    lifecycleDriverId = await provisionDriverFixture(
      "lifecycle-driver",
      ["food", "pharmacy", "grocery", "parcel", "laundry", "shopping", "rides"],
    );
    const providerIds = new Map<string, string>();
    for (const kind of ["food", "pharmacy", "grocery", "parcel", "laundry", "trades", "shopping"]) {
      providerIds.set(kind, await provisionProviderFixture(
        `lifecycle-${kind}`, kind, kind === "trades" ? "Electrician" : "TEST ONLY",
      ));
    }
    bootstrap = await request<typeof bootstrap>("/api/bootstrap");
    const restaurant = bootstrap.restaurants.find((provider) => provider.id === providerIds.get("food"))!;
    const pharmacy = bootstrap.pharmacies.find((provider) => provider.id === providerIds.get("pharmacy"))!;
    const providerFor = (kind: string) =>
      bootstrap.marketplaceProviders.find((candidate) => candidate.id === providerIds.get(kind))!;
    const itemFor = (kind: string) =>
      bootstrap.marketplaceItems.find((candidate) => candidate.kind === kind && candidate.providerId === providerIds.get(kind)) ?? {
        id: `${kind}-test`,
        name: `${kind} regression request`,
        kind,
        providerId: providerFor(kind).id,
        price: 25,
      };
    assert.ok(restaurant);
    assert.ok(pharmacy);

    const inputs = [
      {
        kind: "food",
        providerId: restaurant.id,
        providerName: restaurant.name,
        item: bootstrap.menu.find((item) => item.restaurantId === restaurant.id)!,
        deliveryFee: restaurant.deliveryFee,
      },
      {
        kind: "pharmacy",
        providerId: pharmacy.id,
        providerName: pharmacy.name,
        item: bootstrap.products.find((item) => item.pharmacyId === pharmacy.id)!,
        deliveryFee: pharmacy.deliveryFee,
      },
      ...["grocery", "parcel", "laundry", "trades", "shopping"].map((kind) => {
        const provider = providerFor(kind);
        const item = itemFor(kind);
        return {
          kind,
          providerId: provider.id,
          providerName: provider.name,
          item,
          deliveryFee: provider.deliveryFee,
        };
      }),
    ];

    const orders = [];
    // The catalog is the authority for every order category: a client cannot
    // substitute a cross-provider item, price, name, or delivery fee.
    for (const input of inputs) {
      const rejected = await fetch(`${baseUrl}/api/orders`, {
        ...json({
          kind: input.kind,
          providerId: input.providerId,
          providerName: "forged provider",
          items: [
            {
              id: "forged-item",
              name: "forged item",
              price: -1,
              quantity: 0,
            },
          ],
          address: "NABYA invalid order",
          deliveryFee: -1,
        }),
        headers: {
          "content-type": "application/json",
          "x-test-user-id": "lifecycle-customer",
        },
      });
      assert.equal(rejected.status, 400, `${input.kind} accepted forged order`);
    }
    const emptyItems = await fetch(`${baseUrl}/api/orders`, {
      ...json({
        kind: "food",
        providerId: restaurant.id,
        providerName: restaurant.name,
        items: [],
        address: "NABYA invalid order",
        deliveryFee: restaurant.deliveryFee,
      }),
      headers: {
        "content-type": "application/json",
          "x-test-user-id": "lifecycle-customer",
      },
    });
    assert.equal(emptyItems.status, 400);
    for (const input of inputs) {
      const order = await request<{
        id: string;
        kind: string;
        providerId: string;
        items: Array<{ price: number; quantity: number }>;
        total: number;
        status: string;
         paymentStatus: string;
        driver: null;
      }>(
        "/api/orders",
        json({
          kind: input.kind,
          providerId: input.providerId,
          providerName: input.providerName,
          items: [
            {
              id: input.item.id,
              name: input.item.name,
              price: input.item.price,
              quantity: 1,
            },
          ],
          address: "NABYA regression test address",
          deliveryFee: input.deliveryFee,
          ...(input.kind === "parcel"
            ? {
                pickupAddress: "NABYA pickup",
                deliveryAddress: "NABYA drop-off",
                description: "Regression parcel",
                parcelSize: "small",
              }
            : {}),
          ...(input.kind === "laundry"
            ? { pickupAddress: "NABYA laundry pickup" }
            : {}),
          ...(input.kind === "trades"
            ? {
                description: "Regression repair",
                tradeCategory: "Electrician",
              }
            : {}),
        }),
      );
      createdOrderIds.push(order.id);
      orders.push(order);
      assert.equal("customerId" in order, false);
      assert.equal("commission" in order, false);
      assert.equal("providerEarnings" in order, false);
      assert.equal("driverEarnings" in order, false);
      assert.equal(order.kind, input.kind);
      assert.equal(order.providerId, input.providerId);
      assert.equal(order.status, "awaiting_payment");
      assert.equal(order.paymentStatus, "not_started");
      assert.equal(order.items[0].price, input.item.price);
      const checkout = await request<{ attempt: { id: string } }>("/api/test/payments/checkout", json({
        resourceType: "order", resourceId: order.id, idempotencyKey: `${runId}-lifecycle-${input.kind}`, outcome: "success",
      }));
      createdPaymentAttemptIds.push(checkout.attempt.id);
    }

    const ride = await request<{
      id: string;
      fare: number;
      status: string;
      driver: null;
    }>(
      "/api/rides",
      json({
        pickup: "NABYA pickup station",
        destination: "NABYA destination",
        distance: 8.4,
        duration: "22 mins",
        fare: 40,
      }),
    );
    const invalidRide = await fetch(`${baseUrl}/api/rides`, {
      ...json({
        pickup: "NABYA pickup",
        destination: "NABYA destination",
        distance: 0,
        duration: "0 mins",
        fare: -1,
      }),
      headers: {
        "content-type": "application/json",
          "x-test-user-id": "lifecycle-customer",
      },
    });
    assert.equal(invalidRide.status, 400);
    createdRideIds.push(ride.id);
    assert.equal(ride.status, "awaiting_payment");
    const ridePayment = await request<{ attempt: { id: string } }>("/api/test/payments/checkout", json({
      resourceType: "ride", resourceId: ride.id, idempotencyKey: `${runId}-lifecycle-ride`, outcome: "success",
    }));
    createdPaymentAttemptIds.push(ridePayment.attempt.id);
    assert.equal(ride.driver, null);
    assert.equal("customerId" in ride, false);
    assert.equal("commission" in ride, false);
    assert.equal("driverEarnings" in ride, false);

    const createdIds = new Set(createdOrderIds);
    for (const order of orders) {
      const visible = await request<Array<{ id: string; providerId: string }>>(
        `/api/orders?providerId=${encodeURIComponent(order.providerId)}`,
      );
      const createdForProvider = visible.filter((candidate) =>
        createdIds.has(candidate.id),
      );
      assert.deepEqual(
        createdForProvider.map((candidate) => candidate.id),
        [order.id],
        `provider ${order.providerId} leaked another test order`,
      );
    }

    const food = orders.find((order) => order.kind === "food")!;
    const pharmacyOrder = orders.find((order) => order.kind === "pharmacy")!;
    const grocery = orders.find((order) => order.kind === "grocery")!;
    const parcel = orders.find((order) => order.kind === "parcel")!;
    const laundry = orders.find((order) => order.kind === "laundry")!;
    const trades = orders.find((order) => order.kind === "trades")!;
    const shopping = orders.find((order) => order.kind === "shopping")!;

    const accepted = [food, grocery, laundry, trades, shopping];
    const unowned = await fetch(`${baseUrl}/api/requests/${food.id}/decision`, {
      ...patchJson({ decision: "accept" }),
      headers: { "content-type": "application/json", ...testAuth("lifecycle-grocery", "provider").headers },
    });
    assert.equal(unowned.status, 404, "Another provider must not accept the food owner's order");
    const [stillPending] = await db.select().from(marketplaceOrders).where(eq(marketplaceOrders.id, food.id));
    assert.equal(stillPending.status, "pending");
    for (const order of accepted) {
      const updated = await request<typeof order>(
        `/api/requests/${order.id}/decision`,
        {
          ...patchJson({ decision: "accept" }),
          ...testAuth(`lifecycle-${order.kind}`, "provider"),
        },
      );
      assert.equal(updated.status, "accepted");
      assert.equal(updated.driver, null, "providers must not pre-assign couriers");
    }
    const reviewed = await request<typeof pharmacyOrder>(
      `/api/requests/${pharmacyOrder.id}/decision`,
      {
        ...patchJson({ decision: "review" }),
        ...testAuth("lifecycle-pharmacy", "provider"),
      },
    );
    assert.equal(reviewed.status, "review");
    assert.equal(reviewed.driver, null);
    const rejected = await request<typeof pharmacyOrder>(
      `/api/requests/${pharmacyOrder.id}/decision`,
      {
        ...patchJson({ decision: "reject", reason: "Rejected test review record." }),
        ...testAuth("lifecycle-pharmacy", "provider"),
      },
    );
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.driver, null);

    let lifecycle = await request<typeof food>(
      `/api/orders/${food.id}/status`,
      {
        ...patchJson({ status: "preparing" }),
        ...testAuth("lifecycle-admin", "admin"),
      },
    );
    assert.equal(lifecycle.status, "preparing");
    for (const status of ["ready", "picked up", "in transit", "delivered"]) {
      lifecycle = await request<typeof food>(
        `/api/orders/${food.id}/status`,
        {
          ...patchJson({ status }),
          ...testAuth("lifecycle-admin", "admin"),
        },
      );
      const expectedStatus =
        status === "picked up"
          ? "picked_up"
          : status === "in transit"
            ? "in_transit"
            : status;
      assert.equal(lifecycle.status, expectedStatus);
    }
    for (const order of [shopping]) {
      for (const status of ["preparing", "ready", "picked_up", "in_transit", "delivered"]) {
        const updated = await request<typeof order>(
          `/api/orders/${order.id}/status`,
          {
            ...patchJson({ status }),
            ...testAuth("lifecycle-admin", "admin"),
          },
        );
        assert.equal(updated.status, status);
      }
    }
    for (const status of ["picked_up", "in_transit", "delivered"]) {
      const updated = await request<typeof parcel>(
        `/api/orders/${parcel.id}/status`,
        {
          ...patchJson({ status }),
          ...testAuth("lifecycle-admin", "admin"),
        },
      );
      assert.equal(updated.status, status);
    }
    for (const status of [
      "pickup_ready",
      "picked_up",
      "at_provider",
      "preparing",
      "ready",
      "return_picked_up",
      "returning",
      "delivered",
    ]) {
      const updated = await request<typeof laundry>(
        `/api/orders/${laundry.id}/status`,
        {
          ...patchJson({ status }),
          ...testAuth("lifecycle-admin", "admin"),
        },
      );
      assert.equal(updated.status, status);
    }
    await request<typeof trades>(`/api/orders/${trades.id}/status`, {
      ...patchJson({ status: "in_transit" }),
      ...testAuth("lifecycle-admin", "admin"),
    });
    const completedTrade = await request<typeof trades>(
      `/api/orders/${trades.id}/status`,
      {
        ...patchJson({ status: "completed" }),
        ...testAuth("lifecycle-admin", "admin"),
      },
    );
    assert.equal(completedTrade.status, "completed");
    const acceptedRide = await request<typeof ride>(
      `/api/requests/${ride.id}/decision`,
      {
        ...patchJson({ decision: "accept" }),
        ...testAuth("lifecycle-driver", "driver"),
      },
    );
    assert.equal(acceptedRide.status, "Driver Assigned");
    assert.equal(acceptedRide.driver?.id, lifecycleDriverId);
    const completedRide = await request<typeof ride>(
      `/api/rides/${ride.id}/status`,
      {
        ...patchJson({ status: "Trip Completed" }),
        ...testAuth("lifecycle-driver", "driver"),
      },
    );
    // Ride statuses are stored in canonical lower-case (B16), whatever casing the client sent.
    assert.equal(completedRide.status, "trip completed");

    const afterSummary = await request<typeof beforeSummary>(
      "/api/dashboard/summary",
      testAuth("lifecycle-admin", "admin"),
    );
    assert.equal(afterSummary.totalTransactions - beforeSummary.totalTransactions, 8);
    // These lifecycle fixtures use fake/operational payment proof, not verified
    // Stripe captures. Category volume grows, captured financial KPIs do not.
    assert.equal(afterSummary.grossMarketplaceValue, beforeSummary.grossMarketplaceValue);
    assert.equal(afterSummary.commissionEarned, beforeSummary.commissionEarned);
    for (const kind of [
      "food",
      "pharmacy",
      "grocery",
      "parcel",
      "laundry",
      "trades",
      "shopping",
      "rides",
    ]) {
      assert.equal(
        afterSummary.categoryCounts[kind] - beforeSummary.categoryCounts[kind],
        1,
        `${kind} dashboard count did not increase`,
      );
    }
    assert.equal(afterSummary.activeRequests - beforeSummary.activeRequests, 1);
    assert.equal(
      afterSummary.completedTransactions - beforeSummary.completedTransactions,
      6,
    );

    const completedOrders = await request<Array<{ id: string; status: string }>>(
      "/api/orders?status=completed",
    );
    assert.equal(
      completedOrders.some((order) => order.id === trades.id),
      true,
      "canonical completion status should be queryable",
    );
    const deliveredOrders = await request<Array<{ id: string; status: string }>>(
      "/api/orders?status=delivered",
    );
    assert.equal(
      deliveredOrders.some((order) => order.id === food.id),
      true,
      "legacy delivery status should be queryable after normalization",
    );
  },
  { timeout: 60_000 },
);

test(
  "Phase 3 credentials gate only enrolled services, protect private evidence, and remain readiness-independent",
  async () => {
    const providerId = await provisionProviderFixture(
      "phase3-provider",
      "food",
      "Phase 3 food",
    );
    const driverId = await provisionDriverFixture(
      "phase3-driver",
      ["food", "grocery", "rides"],
    );
    // Keep this fixture out of existing catalog/dispatch assertions. The
    // credential endpoints only require persisted ownership, not activation.
    await db
      .update(marketplaceProviderProfiles)
      .set({ status: "pending_review" })
      .where(eq(marketplaceProviderProfiles.providerId, providerId));
    await db
      .update(marketplaceDriverProfiles)
      .set({ status: "pending_review" })
      .where(eq(marketplaceDriverProfiles.driverId, driverId));
    const ownerUser = "phase3-provider";
    const driverUser = "phase3-driver";
    const adminUser = "phase3-admin";
    const credential = (service: string, credentialType = "operating_licence") => ({
      service,
      credentialType,
      jurisdiction: "NSW",
      issuingAuthority: "Phase 3 test authority",
      credentialNumber: `PRIVATE-NUMBER-${service}-${runId}`,
      issueDate: "2025-01-01",
      expiryDate: "2035-12-31",
      documentReference: `private://phase3/${runId}/${service}`,
      insuranceProviderName: "Private insurer",
      insurancePolicyReference: `PRIVATE-POLICY-${runId}`,
      insuranceCoverageType: "public_liability",
      insuranceCoverageLimit: "1000000",
      insuranceMetadata: { privateReference: `PRIVATE-META-${runId}` },
    });
    const raw = async (path: string, options: RequestInit = {}) => {
      const response = await fetch(`${baseUrl}${path}`, {
        ...options,
        headers: {
          "content-type": "application/json",
          ...(options.headers ?? {}),
        },
      });
      const body = await response.json();
      return { response, body };
    };

    const submitted = await request<{
      id: string;
      lifecycle: string;
      credentialNumber?: string;
      documentReference?: string;
      insurancePolicyReference?: string;
      privateReviewNotes?: string;
    }>("/api/provider/credentials", {
      ...json(credential("food")),
      ...testAuth(ownerUser, "provider"),
    });
    createdPhase3CredentialIds.push(submitted.id);
    assert.equal(submitted.lifecycle, "submitted");
    assert.equal("credentialNumber" in submitted, false);
    assert.equal("documentReference" in submitted, false);
    assert.equal("insurancePolicyReference" in submitted, false);
    assert.equal("privateReviewNotes" in submitted, false);

    const ownerList = await request<Array<Record<string, unknown>>>(
      "/api/provider/credentials",
      testAuth(ownerUser, "provider"),
    );
    assert.equal(ownerList.some((row) => row.id === submitted.id), true);
    assert.equal(
      ownerList.some((row) =>
        Object.values(row).some((value) =>
          typeof value === "string" && value.includes("PRIVATE-"),
        ),
      ),
      false,
    );
    const publicBootstrap = await request<Record<string, unknown>>(
      "/api/bootstrap",
    );
    assert.equal(JSON.stringify(publicBootstrap).includes("PRIVATE-NUMBER"), false);
    assert.equal(JSON.stringify(publicBootstrap).includes("PRIVATE-POLICY"), false);

    const nonAdminDecision = await raw(
      `/api/admin/credentials/${submitted.id}/review`,
      {
        ...patchJson({ lifecycle: "verified", privateReviewNotes: "admin only" }),
        ...testAuth("phase3-customer", "customer"),
      },
    );
    assert.equal(nonAdminDecision.response.status, 404);

    const verified = await request<{
      id: string;
      lifecycle: string;
      credentialNumber: string;
      privateReviewNotes: string;
    }>(`/api/admin/credentials/${submitted.id}/review`, {
      ...patchJson({ lifecycle: "verified", privateReviewNotes: "Private admin note" }),
      ...testAuth(adminUser, "admin"),
    });
    assert.equal(verified.lifecycle, "verified");
    assert.equal(verified.credentialNumber, credential("food").credentialNumber);
    assert.equal(verified.privateReviewNotes, "Private admin note");
    const ownerAfterReview = await request<Array<Record<string, unknown>>>(
      "/api/provider/credentials",
      testAuth(ownerUser, "provider"),
    );
    assert.equal(
      ownerAfterReview.some((row) =>
        Object.values(row).includes("Private admin note"),
      ),
      false,
    );

    const replacement = await request<{
      id: string;
      lifecycle: string;
      credentialNumber?: string;
    }>("/api/provider/credentials", {
      ...json({
        ...credential("food"),
        credentialNumber: `PRIVATE-REPLACEMENT-${runId}`,
        supersedesCredentialId: submitted.id,
      }),
      ...testAuth(ownerUser, "provider"),
    });
    createdPhase3CredentialIds.push(replacement.id);
    assert.equal(replacement.lifecycle, "under_review");
    assert.equal("credentialNumber" in replacement, false);
    const afterReplacement = await request<Array<{ id: string; lifecycle: string }>>(
      "/api/provider/credentials",
      testAuth(ownerUser, "provider"),
    );
    assert.equal(
      afterReplacement.find(({ id }) => id === submitted.id)?.lifecycle,
      "superseded",
    );
    assert.equal(
      afterReplacement.find(({ id }) => id === replacement.id)?.lifecycle,
      "under_review",
    );
    await request(`/api/admin/credentials/${replacement.id}/review`, {
      ...patchJson({ lifecycle: "verified" }),
      ...testAuth(adminUser, "admin"),
    });
    assert.equal(
      await isCredentialServiceEligible("provider", providerId, "food"),
      true,
    );

    const expiredFood = await request<{ id: string }>(
      "/api/driver/credentials",
      {
        ...json(credential("food", "food_delivery_authorisation")),
        ...testAuth(driverUser, "driver"),
      },
    );
    createdPhase3CredentialIds.push(expiredFood.id);
    await request(`/api/admin/credentials/${expiredFood.id}/review`, {
      ...patchJson({ lifecycle: "verified" }),
      ...testAuth(adminUser, "admin"),
    });
    await db
      .update(marketplaceCredentialRecords)
      .set({
        issueDate: "2019-01-01",
        expiryDate: "2020-01-01",
        updatedAt: new Date(),
      })
      .where(eq(marketplaceCredentialRecords.id, expiredFood.id));
    assert.equal(
      await isCredentialServiceEligible("courier", driverId, "food"),
      false,
    );
    // No Phase 3 row exists for grocery, so legacy eligibility remains intact.
    assert.equal(
      await isCredentialServiceEligible("courier", driverId, "grocery"),
      true,
    );

    const reminders = await request<{ id: string }>("/api/driver/credentials", {
      ...json(credential("rides", "rideshare_authorisation")),
      ...testAuth(driverUser, "driver"),
    });
    createdPhase3CredentialIds.push(reminders.id);
    await request(`/api/admin/credentials/${reminders.id}/review`, {
      ...patchJson({ lifecycle: "verified" }),
      ...testAuth(adminUser, "admin"),
    });
    assert.equal(
      await isCredentialServiceEligible("courier", driverId, "rides"),
      true,
    );
    const dueAt = new Date(Date.now() - 60 * 60 * 1000);
    await db
      .update(marketplaceCredentialRecords)
      .set({
        reminder30DueAt: dueAt,
        reminder7DueAt: dueAt,
        updatedAt: new Date(),
      })
      .where(eq(marketplaceCredentialRecords.id, reminders.id));
    const readinessBefore = await db.select().from(marketplaceServiceReadiness);
    const firstProcess = await request<{
      reminders30Recorded: number;
      reminders7Recorded: number;
      expired: number;
    }>("/api/admin/credentials/process", {
      ...json({ at: new Date().toISOString() }),
      ...testAuth(adminUser, "admin"),
    });
    assert.equal(firstProcess.reminders30Recorded, 1);
    assert.equal(firstProcess.reminders7Recorded, 1);
    assert.equal(firstProcess.expired, 1);
    const secondProcess = await request<{
      reminders30Recorded: number;
      reminders7Recorded: number;
      expired: number;
    }>("/api/admin/credentials/process", {
      ...json({ at: new Date().toISOString() }),
      ...testAuth(adminUser, "admin"),
    });
    assert.deepEqual(secondProcess, {
      reminders30Recorded: 0,
      reminders7Recorded: 0,
      expired: 0,
    });
    const reminderAudit = await db
      .select({ eventType: marketplaceCredentialAuditEvents.eventType })
      .from(marketplaceCredentialAuditEvents)
      .where(eq(marketplaceCredentialAuditEvents.credentialId, reminders.id));
    assert.equal(
      reminderAudit.filter(({ eventType }) => eventType === "reminder_30_day").length,
      1,
    );
    assert.equal(
      reminderAudit.filter(({ eventType }) => eventType === "reminder_7_day").length,
      1,
    );
    const expiredRow = await db
      .select({ lifecycle: marketplaceCredentialRecords.lifecycle })
      .from(marketplaceCredentialRecords)
      .where(eq(marketplaceCredentialRecords.id, expiredFood.id));
    assert.equal(expiredRow[0]?.lifecycle, "expired");
    assert.deepEqual(await db.select().from(marketplaceServiceReadiness), readinessBefore);

    const driverProfileAfterMaterialChange = await request<{ status: string }>(
      "/api/driver/profile",
      {
        ...patchJson({
          name: "Integration courier phase3-driver",
          serviceArea: "Changed Phase 3 service area",
          contactEmail: `${runId}-phase3-driver@example.test`,
          contactPhone: "0400000000",
          vehicle: "Materially changed vehicle",
          registration: `P3-${runId.slice(0, 20)}`,
          services: ["food", "grocery", "rides"],
          available: true,
          transportRequirementsAcknowledged: true,
        }),
        ...testAuth(driverUser, "driver"),
      },
    );
    assert.equal(driverProfileAfterMaterialChange.status, "pending_review");
    const reopened = await request<Array<{ id: string; lifecycle: string }>>(
      "/api/driver/credentials",
      testAuth(driverUser, "driver"),
    );
    assert.equal(
      reopened.find(({ id }) => id === reminders.id)?.lifecycle,
      "under_review",
    );
  },
  { timeout: 60_000 },
);

test("keeps acquisition interest draft-only, isolated, and admin-gated across all categories", async () => {
  const categories = ["food", "pharmacy", "grocery", "parcel", "laundry", "trades", "shopping", "rides"];
  for (const category of categories) {
    const response = await fetch(`${baseUrl}/api/acquisition/interest`, {
      ...json({ businessName: `Acquisition ${category} ${runId}`, email: `${category}-${runId}@example.test`, category, independentProviderAcknowledged: true }),
    });
    const responseText = await response.text();
    assert.equal(response.status, 201, responseText);
    const body = JSON.parse(responseText) as { id: string; stage: string };
    assert.equal(body.stage, "interested");
    assert.equal(Object.keys(body).sort().join(","), "id,stage", "public acknowledgement must not expose contact or internal lead data");
    createdAcquisitionLeadIds.push(body.id);
  }
  const missingAcknowledgement = await fetch(`${baseUrl}/api/acquisition/interest`, {
    ...json({ businessName: `No acknowledgement ${runId}`, email: `no-ack-${runId}@example.test`, category: "food" }),
  });
  assert.equal(missingAcknowledgement.status, 400);
  for (const field of ["email", "phone", "website"]) {
    const value = field === "email" ? `dedupe-${runId}@example.test` : field === "phone" ? "0400 123 456" : `https://dedupe-${runId}.example.test`;
    const data: Record<string, unknown> = { businessName: `Dedupe ${field} ${runId}`, email: `unique-${field}-${runId}@example.test`, category: "food", independentProviderAcknowledged: true, [field]: value };
    const first = await fetch(`${baseUrl}/api/acquisition/interest`, json(data));
    assert.equal(first.status, 201);
    const firstBody = await first.json() as { id: string };
    createdAcquisitionLeadIds.push(firstBody.id);
    data.businessName = `Other ${field} ${runId}`;
    if (field !== "email") data.email = `other-${field}-${runId}@example.test`;
    const duplicate = await fetch(`${baseUrl}/api/acquisition/interest`, json(data));
    assert.equal(duplicate.status, 409);
  }
  for (const path of ["/api/admin/acquisition/leads", "/api/admin/acquisition/support", "/api/admin/acquisition/templates"]) {
    const denied = await fetch(`${baseUrl}${path}`, testAuth("acquisition-ordinary", "customer"));
    assert.equal(denied.status, 404);
  }
  const templates = await request<Array<{ category: string; kind: string; draftOnly: boolean }>>("/api/admin/acquisition/templates", testAuth("acquisition-admin", "admin"));
  assert.equal(templates.length, 32);
  assert.ok(templates.every((template) => template.draftOnly));
  const noSend = await fetch(`${baseUrl}/api/admin/acquisition/templates/send`, { ...json({}), ...testAuth("acquisition-admin", "admin") });
  assert.equal(noSend.status, 404);
});

test("lets a synthetic applicant safely claim and view only their submitted interest by verified email", async () => {
  const applicantName = `acquisition-applicant-${runId}`;
  const applicantUserId = testUserId(applicantName);
  const applicantEmail = `${applicantName}@example.test`;
  const response = await fetch(`${baseUrl}/api/acquisition/interest`, {
    ...json({
      businessName: `Synthetic applicant ${runId}`,
      email: applicantEmail,
      category: "trades",
      independentProviderAcknowledged: true,
    }),
  });
  const responseText = await response.text();
  assert.equal(response.status, 201, responseText);
  const acknowledgement = JSON.parse(responseText) as { id: string; stage: string };
  createdAcquisitionLeadIds.push(acknowledgement.id);

  const unrelated = await fetch(`${baseUrl}/api/acquisition/me`, {
    headers: {
      ...testAuth("unrelated-acquisition-applicant", "customer").headers,
      "x-test-user-email": `unrelated-${runId}@example.test`,
    },
  });
  assert.equal(unrelated.status, 404);

  const progressResponse = await fetch(`${baseUrl}/api/acquisition/me`, {
    headers: {
      ...testAuth(applicantName, "customer").headers,
      "x-test-user-email": applicantEmail.toUpperCase(),
    },
  });
  const progressText = await progressResponse.text();
  assert.equal(progressResponse.status, 200, progressText);
  assert.deepEqual(JSON.parse(progressText), {
    id: acknowledgement.id,
    category: "trades",
    stage: "interested",
    requestedInformation: [],
    nextStep: null,
    pendingLegalConfirmation: true,
    operationalOnboardingAllowed: false,
    operationalOnboardingPath: null,
    operationalOnboardingState: "awaiting_review",
  });

  const [lead] = await db
    .select()
    .from(marketplaceAcquisitionLeads)
    .where(eq(marketplaceAcquisitionLeads.id, acknowledgement.id));
  assert.equal(lead.linkedClerkUserId, applicantUserId);
  assert.equal(lead.linkedProviderId, null);
  assert.equal(lead.linkedDriverId, null);
  assert.equal(lead.stage, "interested");

  const providerAccounts = await db
    .select()
    .from(marketplaceProviderAccounts)
    .where(eq(marketplaceProviderAccounts.clerkUserId, applicantUserId));
  const driverAccounts = await db
    .select()
    .from(marketplaceDriverAccounts)
    .where(eq(marketplaceDriverAccounts.clerkUserId, applicantUserId));
  assert.equal(providerAccounts.length, 0);
  assert.equal(driverAccounts.length, 0);

  const secondRead = await fetch(`${baseUrl}/api/acquisition/me`, {
    headers: testAuth(applicantName, "customer").headers,
  });
  assert.equal(secondRead.status, 200);
  assert.equal((await secondRead.json() as { id: string }).id, acknowledgement.id);
});

test("links an existing signed-in Clerk account during interest submission for immediate application status", async () => {
  const applicantName = `authenticated-interest-${runId}`;
  const applicantUserId = testUserId(applicantName);
  const applicantEmail = `${applicantName}@example.test`;
  const input = {
    businessName: `Authenticated applicant ${runId}`,
    email: applicantEmail,
    category: "grocery",
    independentProviderAcknowledged: true,
  };
  const authHeaders = {
    ...testAuth(applicantName, "customer").headers,
    "x-test-user-email": applicantEmail,
  };

  const submitted = await fetch(`${baseUrl}/api/acquisition/interest`, {
    ...json(input),
    headers: { "content-type": "application/json", ...authHeaders },
  });
  const submittedText = await submitted.text();
  assert.equal(submitted.status, 201, submittedText);
  const acknowledgement = JSON.parse(submittedText) as {
    id: string;
    stage: string;
  };
  createdAcquisitionLeadIds.push(acknowledgement.id);
  assert.equal(acknowledgement.stage, "interested");

  const immediateStatus = await fetch(`${baseUrl}/api/acquisition/me`, {
    headers: testAuth(applicantName, "customer").headers,
  });
  const immediateStatusText = await immediateStatus.text();
  assert.equal(immediateStatus.status, 200, immediateStatusText);
  assert.equal(
    (JSON.parse(immediateStatusText) as { id: string }).id,
    acknowledgement.id,
  );

  const duplicateSubmission = await fetch(
    `${baseUrl}/api/acquisition/interest`,
    {
      ...json(input),
      headers: { "content-type": "application/json", ...authHeaders },
    },
  );
  assert.equal(duplicateSubmission.status, 200);
  assert.equal(
    ((await duplicateSubmission.json()) as { id: string }).id,
    acknowledgement.id,
  );
  const linkedLeads = await db
    .select({ id: marketplaceAcquisitionLeads.id })
    .from(marketplaceAcquisitionLeads)
    .where(
      eq(
        marketplaceAcquisitionLeads.linkedClerkUserId,
        applicantUserId,
      ),
    );
  assert.deepEqual(linkedLeads, [{ id: acknowledgement.id }]);
});

test("keeps acquisition onboarding separate from unrelated ownership across all eight categories", async () => {
  const categories = ["food", "pharmacy", "grocery", "parcel", "laundry", "trades", "shopping", "rides"] as const;

  for (const category of categories) {
    const applicantName = `acquisition-boundary-${category}-${runId}`;
    const applicantUserId = testUserId(applicantName);
    const applicantEmail = `${applicantName}@example.test`;
    const interest = await fetch(`${baseUrl}/api/acquisition/interest`, json({
      businessName: `Boundary ${category} ${runId}`,
      email: applicantEmail,
      category,
      independentProviderAcknowledged: true,
    }));
    const interestText = await interest.text();
    assert.equal(interest.status, 201, interestText);
    const acknowledgement = JSON.parse(interestText) as { id: string };
    createdAcquisitionLeadIds.push(acknowledgement.id);

    const auth = {
      headers: {
        ...testAuth(applicantName, "customer").headers,
        "x-test-user-email": applicantEmail,
      },
    };
    const interestedProgress = await request<{
      stage: string;
      operationalOnboardingAllowed: boolean;
      operationalOnboardingPath: string | null;
      operationalOnboardingState: string;
    }>("/api/acquisition/me", auth);
    assert.deepEqual(interestedProgress, {
      ...interestedProgress,
      stage: "interested",
      operationalOnboardingAllowed: false,
      operationalOnboardingPath: null,
      operationalOnboardingState: "awaiting_review",
    });

    const adminAuth = testAuth(`acquisition-boundary-admin-${category}`, "admin");
    const adminLeads = await request<Array<{
      id: string;
      category: string;
      stage: string;
      businessName: string;
      email: string | null;
      source: string;
      nextStep: string | null;
      linkedClerkUserId: string | null;
      linkedProviderId: string | null;
      linkedDriverId: string | null;
      accountCreated: boolean;
      ownershipLinked: boolean;
      complianceReviewStatus: string | null;
      stripeSandboxStatus: string | null;
      activationStatus: string | null;
    }>>("/api/admin/acquisition/leads", adminAuth);
    const adminLead = adminLeads.find((lead) => lead.id === acknowledgement.id);
    assert.deepEqual(adminLead, {
      ...adminLead,
      id: acknowledgement.id,
      category,
      stage: "interested",
      businessName: `Boundary ${category} ${runId}`,
      email: applicantEmail,
      source: "public_join_form",
      nextStep: null,
      linkedClerkUserId: applicantUserId,
      linkedProviderId: null,
      linkedDriverId: null,
      accountCreated: true,
      ownershipLinked: false,
      complianceReviewStatus: null,
      stripeSandboxStatus: null,
      activationStatus: null,
    });

    for (const forbiddenStage of ["approved", "active"]) {
      const forbiddenTransition = await fetch(
        `${baseUrl}/api/admin/acquisition/leads/${acknowledgement.id}/stage`,
        {
          ...patchJson({ stage: forbiddenStage }),
          headers: {
            "content-type": "application/json",
            ...adminAuth.headers,
          },
        },
      );
      assert.equal(forbiddenTransition.status, 409);
    }

    const transition = await fetch(`${baseUrl}/api/admin/acquisition/leads/${acknowledgement.id}/stage`, {
      ...patchJson({ stage: "application_started", note: "Synthetic invitation boundary test" }),
      headers: {
        "content-type": "application/json",
        ...adminAuth.headers,
      },
    });
    const transitionText = await transition.text();
    assert.equal(transition.status, 200, transitionText);
    const transitionedLead = JSON.parse(transitionText) as {
      stage: string;
      linkedProviderId: string | null;
      linkedDriverId: string | null;
      ownershipLinked: boolean;
      complianceReviewStatus: string | null;
      stripeSandboxStatus: string | null;
      activationStatus: string | null;
    };
    assert.deepEqual(transitionedLead, {
      ...transitionedLead,
      stage: "application_started",
      linkedProviderId: null,
      linkedDriverId: null,
      ownershipLinked: false,
      complianceReviewStatus: null,
      stripeSandboxStatus: null,
      activationStatus: null,
    });

    const [providerAccounts, driverAccounts] = await Promise.all([
      db.select().from(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.clerkUserId, applicantUserId)),
      db.select().from(marketplaceDriverAccounts).where(eq(marketplaceDriverAccounts.clerkUserId, applicantUserId)),
    ]);
    assert.equal(providerAccounts.length, 0);
    assert.equal(driverAccounts.length, 0);

    if (category === "rides") {
      const unapproved = await request<{
        operationalOnboardingAllowed: boolean;
      }>("/api/acquisition/me", testAuth(applicantName, "customer"));
      assert.equal(unapproved.operationalOnboardingAllowed, false);
      const approval = await fetch(
        `${baseUrl}/api/admin/acquisition/leads/${acknowledgement.id}/driver-eligibility`,
        {
          ...patchJson({ approved: true }),
          headers: {
            "content-type": "application/json",
            ...adminAuth.headers,
          },
        },
      );
      assert.equal(approval.status, 200, await approval.text());
    }
    const invitedProgress = await request<{
      operationalOnboardingAllowed: boolean;
      operationalOnboardingPath: string | null;
      operationalOnboardingState: string;
    }>("/api/acquisition/me", testAuth(applicantName, "customer"));
    assert.equal(invitedProgress.operationalOnboardingAllowed, true);
    assert.equal(invitedProgress.operationalOnboardingPath, category === "rides" ? "/driver" : "/provider");
    assert.equal(invitedProgress.operationalOnboardingState, "ready");

    const onboardingResponse = category === "rides"
      ? await fetch(`${baseUrl}/api/driver/profile`, {
          ...json({
            name: `Boundary rides driver ${runId}`,
            serviceArea: "Sydney metro",
            contactEmail: applicantEmail,
            contactPhone: "0400000000",
            vehicle: "Synthetic test vehicle",
            registration: `TEST${runId.slice(0, 6)}`,
            services: ["rides"],
            available: true,
            transportRequirementsAcknowledged: true,
          }),
          headers: {
            "content-type": "application/json",
            ...testAuth(applicantName, "customer").headers,
          },
        })
      : await fetch(`${baseUrl}/api/provider/profile`, {
          ...json({
            name: `Boundary ${category} provider ${runId}`,
            kind: category,
            serviceArea: "Sydney metro",
            contactEmail: applicantEmail,
            contactPhone: "0400000000",
            isOpen: false,
            services: [`${category} service`],
            offerings: [{
              name: `${category} test offering`,
              description: "Synthetic onboarding regression fixture",
              category: category === "trades" ? "Electrician" : `${category} category`,
              price: 17,
            }],
            ...(category === "pharmacy" ? { pharmacyComplianceAcknowledged: true } : {}),
            ...(category === "trades" ? { professionalCategory: "Electrician" } : {}),
          }),
          headers: {
            "content-type": "application/json",
            ...testAuth(applicantName, "customer").headers,
          },
        });
    const onboardingText = await onboardingResponse.text();
    assert.equal(onboardingResponse.status, 201, onboardingText);
    const operationalProfile = JSON.parse(onboardingText) as {
      providerId?: string;
      driverId?: string;
      status: string;
    };
    const operationalProfileId = operationalProfile.providerId ?? operationalProfile.driverId;
    assert.ok(operationalProfileId);
    if (operationalProfile.providerId) createdProviderProfileIds.push(operationalProfile.providerId);
    if (operationalProfile.driverId) createdDriverProfileIds.push(operationalProfile.driverId);
    assert.equal(
      operationalProfile.status,
      category === "pharmacy" ? "pending_compliance" : "pending_review",
    );

    const [linkedLead] = await db
      .select()
      .from(marketplaceAcquisitionLeads)
      .where(eq(marketplaceAcquisitionLeads.id, acknowledgement.id));
    assert.equal(linkedLead.stage, "information_submitted");
    assert.equal(
      linkedLead.linkedProviderId,
      category === "rides" ? null : operationalProfileId,
    );
    assert.equal(
      linkedLead.linkedDriverId,
      category === "rides" ? operationalProfileId : null,
    );

    const linkedProgress = await request<{
      stage: string;
      operationalOnboardingAllowed: boolean;
      operationalOnboardingPath: string | null;
      operationalOnboardingState: string;
    }>("/api/acquisition/me", testAuth(applicantName, "customer"));
    assert.deepEqual(linkedProgress, {
      ...linkedProgress,
      stage: "information_submitted",
      operationalOnboardingAllowed: true,
      operationalOnboardingPath: category === "rides" ? "/driver" : "/provider",
      operationalOnboardingState: "linked",
    });

    const reviewedAdminLeads = await request<Array<{
      id: string;
      ownershipLinked: boolean;
      complianceReviewStatus: string | null;
      stripeSandboxStatus: string | null;
      activationStatus: string | null;
    }>>("/api/admin/acquisition/leads", adminAuth);
    const reviewedAdminLead = reviewedAdminLeads.find(
      (lead) => lead.id === acknowledgement.id,
    );
    assert.ok(reviewedAdminLead);
    assert.equal(reviewedAdminLead.ownershipLinked, true);
    assert.equal(reviewedAdminLead.complianceReviewStatus, operationalProfile.status);
    assert.equal(reviewedAdminLead.stripeSandboxStatus, "not_started");
    assert.equal(reviewedAdminLead.activationStatus, operationalProfile.status);

    const prematureApproval = await fetch(
      `${baseUrl}/api/admin/acquisition/leads/${acknowledgement.id}/stage`,
      {
        ...patchJson({ stage: "approved" }),
        headers: {
          "content-type": "application/json",
          ...adminAuth.headers,
        },
      },
    );
    assert.equal(prematureApproval.status, 409);
    const prematureActive = await fetch(
      `${baseUrl}/api/admin/acquisition/leads/${acknowledgement.id}/stage`,
      {
        ...patchJson({ stage: "active" }),
        headers: {
          "content-type": "application/json",
          ...adminAuth.headers,
        },
      },
    );
    assert.equal(prematureActive.status, 409);

    const pendingProfiles = category === "rides"
      ? await request<Array<{ driverId: string; status: string }>>(
          "/api/admin/driver-profiles",
          adminAuth,
        )
      : await request<Array<{ providerId: string; status: string }>>(
          "/api/admin/provider-profiles",
          adminAuth,
        );
    assert.equal(
      pendingProfiles.some((profile) =>
        ("providerId" in profile ? profile.providerId : profile.driverId) === operationalProfileId &&
        (profile.status === "pending_review" || profile.status === "pending_compliance")
      ),
      true,
    );
    if (category === "rides") {
      const pendingDriver = (
        pendingProfiles as Array<{
          driverId: string;
          approvalReady: boolean;
          rejectionReady: boolean;
          approvalBlockers: string[];
        }>
      ).find((profile) => profile.driverId === operationalProfileId);
      assert.ok(pendingDriver);
      assert.equal(pendingDriver.approvalReady, false);
      assert.equal(pendingDriver.rejectionReady, false);
      assert.deepEqual(
        new Set(pendingDriver.approvalBlockers),
        new Set([
          "acquisition_stage_not_under_review",
          "payout_not_ready",
        ]),
      );
    }

    await markAccountStripeReady(applicantName, category === "rides" ? "driver" : "provider");
    const underReviewStage = await request<{ stage: string }>(
      `/api/admin/acquisition/leads/${acknowledgement.id}/stage`,
      {
        ...patchJson({ stage: "under_review", note: "Synthetic compliance review started" }),
        ...adminAuth,
      },
    );
    assert.equal(underReviewStage.stage, "under_review");
    if (category === "rides") {
      const readyProfiles = await request<Array<{
        driverId: string;
        approvalReady: boolean;
        rejectionReady: boolean;
        approvalBlockers: string[];
      }>>("/api/admin/driver-profiles", adminAuth);
      const readyDriver = readyProfiles.find(
        (profile) => profile.driverId === operationalProfileId,
      );
      assert.ok(readyDriver);
      assert.equal(readyDriver.approvalReady, true);
      assert.equal(readyDriver.rejectionReady, true);
      assert.deepEqual(readyDriver.approvalBlockers, []);
    }

    const blockedUnderReviewApproval = await fetch(
      `${baseUrl}/api/admin/acquisition/leads/${acknowledgement.id}/stage`,
      {
        ...patchJson({ stage: "approved" }),
        headers: {
          "content-type": "application/json",
          ...adminAuth.headers,
        },
      },
    );
    assert.equal(blockedUnderReviewApproval.status, 409);

    const incompleteReview = category === "rides"
      ? approvedCourierReview(["rides"])
      : approvedProviderReview(category);
    incompleteReview.checklist = incompleteReview.checklist.slice(1);
    incompleteReview.evidenceReferences = incompleteReview.evidenceReferences.slice(1);
    const incompleteApproval = await fetch(
      category === "rides"
        ? `${baseUrl}/api/admin/driver-profiles/${operationalProfileId}/decision`
        : `${baseUrl}/api/admin/provider-profiles/${operationalProfileId}/decision`,
      {
        ...patchJson(incompleteReview),
        headers: {
          "content-type": "application/json",
          ...adminAuth.headers,
        },
      },
    );
    assert.equal(incompleteApproval.status, 409);

    const completeReview = category === "rides"
      ? approvedCourierReview(["rides"])
      : approvedProviderReview(category);
    const approval = await fetch(
      category === "rides"
        ? `${baseUrl}/api/admin/driver-profiles/${operationalProfileId}/decision`
        : `${baseUrl}/api/admin/provider-profiles/${operationalProfileId}/decision`,
      {
        ...patchJson(completeReview),
        headers: {
          "content-type": "application/json",
          ...adminAuth.headers,
        },
      },
    );
    const approvalText = await approval.text();
    assert.equal(approval.status, 200, approvalText);
    assert.equal((JSON.parse(approvalText) as { status: string }).status, "active");

    const [review] = await db
      .select()
      .from(marketplaceOnboardingReviews)
      .where(eq(marketplaceOnboardingReviews.subjectId, operationalProfileId));
    assert.equal(review?.subjectType, category === "rides" ? "courier" : "provider");
    assert.equal(review?.reviewerClerkUserId, testUserId(`acquisition-boundary-admin-${category}`));
    assert.deepEqual(
      review?.serviceScopes,
      category === "rides" ? ["rides"] : [category],
    );
    const requiredReviewChecks = category === "rides"
      ? approvedCourierReview(["rides"]).checklist
      : approvedProviderReview(category).checklist;
    assert.deepEqual(review?.checklist, requiredReviewChecks);
    assert.equal(review?.evidenceReferences.length, requiredReviewChecks.length);

    const [activeLead] = await db
      .select()
      .from(marketplaceAcquisitionLeads)
      .where(eq(marketplaceAcquisitionLeads.id, acknowledgement.id));
    assert.equal(activeLead.stage, "active");

    const finalAdminLeads = await request<Array<{
      id: string;
      stage: string;
      complianceReviewStatus: string | null;
      activationStatus: string | null;
      stripeSandboxStatus: string | null;
    }>>("/api/admin/acquisition/leads", adminAuth);
    const finalAdminLead = finalAdminLeads.find((lead) => lead.id === acknowledgement.id);
    assert.ok(finalAdminLead);
    assert.equal(finalAdminLead.stage, "active");
    assert.equal(finalAdminLead.complianceReviewStatus, "active");
    assert.equal(finalAdminLead.activationStatus, "active");
    assert.equal(finalAdminLead.stripeSandboxStatus, "active");
    if (category === "rides") {
      const courierAccount = await request<{
        driver: { id: string } | null;
        profile: { driverId: string; status: string } | null;
      }>("/api/driver/account", testAuth(applicantName, "driver"));
      assert.equal(courierAccount.driver?.id, operationalProfileId);
      assert.equal(courierAccount.profile?.driverId, operationalProfileId);
      assert.equal(courierAccount.profile?.status, "active");
      const courierQueue = await fetch(
        `${baseUrl}/api/orders?scope=driver`,
        testAuth(applicantName, "driver"),
      );
      assert.equal(courierQueue.status, 200, await courierQueue.text());
      const [preservedOwner] = await db
        .select()
        .from(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.clerkUserId, applicantUserId));
      assert.equal(preservedOwner?.driverId, operationalProfileId);
      assert.equal(preservedOwner?.status, "active");
    }
  }

  const conflictingApplicant = `acquisition-existing-owner-${runId}`;
  const conflictingUserId = testUserId(conflictingApplicant);
  const unrelatedProviderId = await provisionProviderFixture(conflictingApplicant, "laundry", "Laundry");
  await db.delete(marketplaceAcquisitionLeads)
    .where(eq(marketplaceAcquisitionLeads.linkedClerkUserId, conflictingUserId));
  const conflictingEmail = `${conflictingApplicant}@example.test`;
  const interest = await fetch(`${baseUrl}/api/acquisition/interest`, json({
    businessName: `New food interest ${runId}`,
    email: conflictingEmail,
    category: "food",
    independentProviderAcknowledged: true,
  }));
  const interestText = await interest.text();
  assert.equal(interest.status, 201, interestText);
  const acknowledgement = JSON.parse(interestText) as { id: string };
  createdAcquisitionLeadIds.push(acknowledgement.id);

  const claimHeaders = {
    ...testAuth(conflictingApplicant, "customer").headers,
    "x-test-user-email": conflictingEmail,
  };
  const interestedProgress = await request<{
    stage: string;
    operationalOnboardingAllowed: boolean;
    operationalOnboardingPath: string | null;
    operationalOnboardingState: string;
  }>("/api/acquisition/me", { headers: claimHeaders });
  assert.equal(interestedProgress.stage, "interested");
  assert.equal(interestedProgress.operationalOnboardingAllowed, false);
  assert.equal(interestedProgress.operationalOnboardingPath, null);
  assert.equal(interestedProgress.operationalOnboardingState, "awaiting_review");

  const [accountBeforeInvitation] = await db.select().from(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.clerkUserId, conflictingUserId));
  const [profileBeforeInvitation] = await db.select().from(marketplaceProviderProfiles).where(eq(marketplaceProviderProfiles.providerId, unrelatedProviderId));

  const transition = await fetch(`${baseUrl}/api/admin/acquisition/leads/${acknowledgement.id}/stage`, {
    ...patchJson({ stage: "application_started", note: "Synthetic ownership-conflict test" }),
    headers: {
      "content-type": "application/json",
      ...testAuth("acquisition-existing-owner-admin", "admin").headers,
    },
  });
  assert.equal(transition.status, 200, await transition.text());

  const invitedProgress = await request<{
    operationalOnboardingAllowed: boolean;
    operationalOnboardingPath: string | null;
    operationalOnboardingState: string;
  }>("/api/acquisition/me", testAuth(conflictingApplicant, "customer"));
  assert.equal(invitedProgress.operationalOnboardingAllowed, false);
  assert.equal(invitedProgress.operationalOnboardingPath, null);
  assert.equal(invitedProgress.operationalOnboardingState, "ownership_conflict");

  for (const path of ["/api/provider/account", "/api/provider/profile"]) {
    const directRead = await fetch(`${baseUrl}${path}`, testAuth(conflictingApplicant, "customer"));
    assert.equal(directRead.status, 409);
  }
  const directEdit = await fetch(`${baseUrl}/api/provider/profile`, {
    ...patchJson({
      name: "Attempted unrelated edit",
      kind: "laundry",
      serviceArea: "Changed area",
      contactEmail: "changed@example.test",
      contactPhone: "0400999999",
      isOpen: false,
      services: ["Changed service"],
      offerings: [{ name: "Changed offering", price: 1 }],
    }),
    headers: {
      "content-type": "application/json",
      ...testAuth(conflictingApplicant, "customer").headers,
    },
  });
  assert.equal(directEdit.status, 409);

  const [lead] = await db.select().from(marketplaceAcquisitionLeads).where(eq(marketplaceAcquisitionLeads.id, acknowledgement.id));
  assert.equal(lead.linkedClerkUserId, conflictingUserId);
  assert.equal(lead.linkedProviderId, null);
  assert.equal(lead.linkedDriverId, null);
  const [preservedAccount] = await db.select().from(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.clerkUserId, conflictingUserId));
  const [preservedProfile] = await db.select().from(marketplaceProviderProfiles).where(eq(marketplaceProviderProfiles.providerId, unrelatedProviderId));
  assert.deepEqual(preservedAccount, accountBeforeInvitation);
  assert.deepEqual(preservedProfile, profileBeforeInvitation);
  assert.equal(preservedAccount.providerId, unrelatedProviderId);
});

test("rejects a synthetic non-OTC product at pharmacy checkout", async () => {
  const bootstrap = await request<{
    pharmacies: Array<{ id: string; name: string; deliveryFee: number }>;
    products: Array<{
      id: string;
      pharmacyId: string;
      name: string;
      price: number;
      otc: boolean;
    }>;
  }>("/api/bootstrap");
  const pharmacy = bootstrap.pharmacies.find(
    ({ id }) => id === "test-provider-pharmacy",
  );
  const ineligible = bootstrap.products.find(
    ({ id }) => id === "test-item-pharmacy-ineligible",
  );
  assert.ok(pharmacy);
  assert.ok(ineligible);
  assert.equal(ineligible.otc, false);

  const response = await fetch(`${baseUrl}/api/orders`, {
    ...json({
      kind: "pharmacy",
      providerId: pharmacy.id,
      providerName: pharmacy.name,
      items: [{
        id: ineligible.id,
        name: ineligible.name,
        price: ineligible.price,
        quantity: 1,
      }],
      address: "Synthetic test address",
      deliveryFee: pharmacy.deliveryFee,
    }),
    headers: {
      "content-type": "application/json",
      ...testAuth("synthetic-otc-boundary-customer", "customer").headers,
    },
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "Only eligible OTC and non-prescription products can use pharmacy checkout",
  });
});

test(
  "accepts every Parcel size from the customer flow using server catalog prices",
  async () => {
    const bootstrap = await request<{
      marketplaceProviders: Array<{
        id: string;
        name: string;
        kind: string;
        deliveryFee: number;
      }>;
      marketplaceItems: Array<{
        id: string;
        name: string;
        kind: string;
        providerId: string;
        price: number;
      }>;
    }>("/api/bootstrap");
    const provider = bootstrap.marketplaceProviders.find(
      (candidate) => candidate.kind === "parcel",
    );
    assert.ok(provider);

    const expectedSizes = ["parcel-small", "parcel-medium", "parcel-large"];
    for (const expected of expectedSizes) {
      const catalogItem = bootstrap.marketplaceItems.find(
        (item) =>
          item.id === expected &&
          item.kind === "parcel" &&
          item.providerId === provider.id,
      );
      assert.ok(catalogItem, `${expected} is missing from the server catalog`);

      const order = await request<{
        id: string;
        providerId: string;
        items: Array<{ id: string; name: string; price: number; quantity: number }>;
        total: number;
      }>("/api/orders", {
        ...json({
          kind: "parcel",
          providerId: provider.id,
          providerName: "forged provider name",
          items: [
            {
              id: expected,
              name: "forged parcel name",
              price: 0.01,
              quantity: 1,
            },
          ],
          address: "Central Station, Sydney NSW",
          pickupAddress: "Circular Quay, Sydney NSW",
          deliveryAddress: "Central Station, Sydney NSW",
          deliveryFee: 0,
          parcelSize: expected.replace("parcel-", ""),
        }),
        ...testAuth(`parcel-size-${expected}`),
      });
      createdOrderIds.push(order.id);
      assert.equal(order.providerId, provider.id);
      assert.deepEqual(order.items[0], {
        id: catalogItem.id,
        name: catalogItem.name,
        price: catalogItem.price,
        category: catalogItem.category,
        quantity: 1,
      });
      assert.equal(
        order.total,
        Math.round((catalogItem.price + provider.deliveryFee) * 100) / 100,
      );
    }
  },
  { timeout: 60_000 },
);

test(
  "keeps every trade request matched to its selected category and displayed price",
  async () => {
    const bootstrap = await request<{
      marketplaceProviders: Array<{
        id: string;
        name: string;
        kind: string;
        deliveryFee: number;
        categories: string[];
      }>;
      marketplaceItems: Array<{
        id: string;
        name: string;
        kind: string;
        providerId: string;
        category: string;
        price: number;
      }>;
    }>("/api/bootstrap");
    const expectedAvailable = ["Plumber", "Electrician", "Handyman"];

    for (const category of expectedAvailable) {
      const provider = bootstrap.marketplaceProviders.find(
        (candidate) =>
          candidate.kind === "trades" &&
          candidate.categories.includes(category),
      );
      const item = bootstrap.marketplaceItems.find(
        (candidate) =>
          candidate.providerId === provider?.id &&
          candidate.kind === "trades" &&
          candidate.category === category,
      );
      assert.ok(provider, `${category} provider is unavailable`);
      assert.ok(item, `${category} service is unavailable`);

      if (item.price <= 0) {
        const response = await fetch(`${baseUrl}/api/orders`, {
          ...json({kind: "trades", providerId: provider.id, providerName: provider.name,
            items: [{id: item.id, name: item.name, price: 999, quantity: 1}],
            address: "NABYA category-safe trade enquiry", description: "Leaking kitchen sink pipe needs repair", deliveryFee: 999, tradeCategory: category}),
          headers: { "content-type": "application/json", ...testAuth(`trade-category-${category.toLowerCase()}`).headers },
        });
        const rejection = await response.json();
        assert.equal(response.status, 409, JSON.stringify(rejection));
        assert.equal(rejection.code, "trade_booking_fee_required");
        continue;
      }
      const order = await request<{
        id: string;
        providerName: string;
        tradeCategory: string;
        items: Array<{ id: string; name: string; price: number; category: string }>;
        deliveryFee: number;
        total: number;
      }>("/api/orders", {
        ...json({
          kind: "trades",
          providerId: provider.id,
          providerName: "forged provider",
          items: [
            {
              id: item.id,
              name: "forged service",
              price: 999,
              quantity: 1,
            },
          ],
          address: "NABYA category-safe trade request",
          description: "Leaking kitchen sink pipe needs repair",
          deliveryFee: 999,
          tradeCategory: category,
        }),
        ...testAuth(`trade-category-${category.toLowerCase()}`),
      });
      createdOrderIds.push(order.id);
      assert.equal(order.providerName, provider.name);
      assert.equal(order.tradeCategory, category);
      assert.deepEqual(order.items[0], {
        id: item.id,
        name: item.name,
        price: item.price,
        category: item.category,
        quantity: 1,
      });
      assert.equal(order.deliveryFee, provider.deliveryFee);
      assert.equal(order.total, item.price + provider.deliveryFee);
    }

    for (const unavailableCategory of ["Cleaner", "Gardener", "Painter"]) {
      const compatibleProvider = bootstrap.marketplaceProviders.find(
        (provider) =>
          provider.kind === "trades" &&
          provider.categories.includes(unavailableCategory),
      );
      const compatibleItem = bootstrap.marketplaceItems.find(
        (item) =>
          item.kind === "trades" && item.category === unavailableCategory,
      );
      assert.equal(compatibleProvider, undefined);
      assert.equal(compatibleItem, undefined);
    }

    const electricalProvider = bootstrap.marketplaceProviders.find(
      (provider) => provider.id === "trades-spark",
    );
    const electricalItem = bootstrap.marketplaceItems.find(
      (item) => item.id === "trades-1",
    );
    assert.ok(electricalProvider);
    assert.ok(electricalItem);
    for (const tradeCategory of [undefined, "Plumber"]) {
      const mismatched = await fetch(`${baseUrl}/api/orders`, {
        ...json({
          kind: "trades",
          providerId: electricalProvider.id,
          providerName: electricalProvider.name,
          items: [
            {
              id: electricalItem.id,
              name: electricalItem.name,
              price: electricalItem.price,
              quantity: 1,
            },
          ],
          address: "NABYA mismatched trade request",
          description: "Leaking kitchen sink pipe needs repair",
          deliveryFee: electricalProvider.deliveryFee,
          ...(tradeCategory ? { tradeCategory } : {}),
        }),
        headers: {
          "content-type": "application/json",
          "x-test-user-id": testUserId("trade-category-mismatch"),
        },
      });
      assert.equal(mismatched.status, 400);
    }
  },
  { timeout: 60_000 },
);

test(
  "persists provider ownership and blocks cross-provider access",
  async () => {
    const unauthenticated = await fetch(`${baseUrl}/api/provider/account`);
    assert.equal(unauthenticated.status, 401);
    const firstProviderId = await provisionProviderFixture("provider-owner-a");
    const secondProviderId = await provisionProviderFixture("provider-owner-b");

    const bootstrap = await request<{
      restaurants: Array<{ id: string; name: string; deliveryFee: number }>;
      menu: Array<{ id: string; restaurantId: string; name: string; price: number }>;
    }>("/api/bootstrap");
    assert.ok(bootstrap.menu[0]);

    const firstAccount = await request<{
      provider: { id: string };
    }>("/api/provider/account", testAuth("provider-owner-a"));
    assert.equal(firstAccount.provider.id, firstProviderId);
    const firstProvider = bootstrap.restaurants.find(
      ({ id }) => id === firstProviderId,
    );
    const secondProvider = bootstrap.restaurants.find(
      ({ id }) => id === secondProviderId,
    );
    assert.ok(firstProvider);
    assert.ok(secondProvider);

    const duplicateAccount = await fetch(`${baseUrl}/api/provider/account`, {
      ...json({ providerId: secondProvider.id }),
      ...testAuth("provider-owner-a"),
      headers: {
        "content-type": "application/json",
        ...testAuth("provider-owner-a").headers,
      },
    });
    assert.equal(duplicateAccount.status, 409);

    const orderFor = async (
      customerId: string,
      provider: typeof firstProvider,
    ) => {
      const providerItem = bootstrap.menu.find(
        (candidate) => candidate.restaurantId === provider.id,
      );
      assert.ok(providerItem);
      const order = await request<{ id: string; providerId: string }>(
        "/api/orders",
        {
          ...json({
            kind: "food",
            providerId: provider.id,
            providerName: provider.name,
            items: [
              {
                id: providerItem.id,
                name: providerItem.name,
                price: providerItem.price,
                quantity: 1,
              },
            ],
            address: "NABYA provider ownership test",
            deliveryFee: provider.deliveryFee,
          }),
          ...testAuth(customerId),
        },
      );
      createdOrderIds.push(order.id);
      return order;
    };
    const firstOrder = await orderFor(
      "provider-security-customer-a",
      firstProvider,
    );
    const secondOrder = await orderFor(
      "provider-security-customer-b",
      secondProvider,
    );
    await activateTestPayment("order", firstOrder.id, "provider-security-customer-a", "provider-scope");

    const scopedOrders = await request<Array<{ id: string; providerId: string }>>(
      `/api/orders?scope=provider&providerId=${encodeURIComponent(secondProvider.id)}`,
      testAuth("provider-owner-a", "provider", secondProvider.id),
    );
    const scopedIds = new Set(scopedOrders.map(({ id }) => id));
    assert.equal(scopedIds.has(firstOrder.id), true);
    assert.equal(scopedIds.has(secondOrder.id), false);
    assert.equal(
      scopedOrders.every(({ providerId }) => providerId === firstProvider.id),
      true,
    );

    const crossProviderDecision = await fetch(
      `${baseUrl}/api/requests/${secondOrder.id}/decision`,
      {
        ...patchJson({ decision: "accept" }),
        headers: {
          "content-type": "application/json",
          ...testAuth(
            "provider-owner-a",
            "provider",
            secondProvider.id,
          ).headers,
        },
      },
    );
    assert.equal(crossProviderDecision.status, 404);
    const accepted = await request<{ status: string }>(
      `/api/requests/${firstOrder.id}/decision`,
      {
        ...patchJson({ decision: "accept" }),
        ...testAuth("provider-owner-a", "provider", secondProvider.id),
      },
    );
    assert.equal(accepted.status, "accepted");

    const providerDashboard = await fetch(
      `${baseUrl}/api/dashboard/summary`,
      testAuth("provider-owner-a", "provider", secondProvider.id),
    );
    assert.equal(providerDashboard.status, 404);

    const providerRides = await request<Array<{ id: string }>>(
      "/api/rides",
      testAuth("provider-owner-a", "provider", secondProvider.id),
    );
    assert.equal(
      providerRides.some(({ id }) => createdRideIds.includes(id)),
      false,
    );
  },
  { timeout: 60_000 },
);

test("allows only one persisted ownership role", async () => {
  const providerId = await createProviderFixture("role-race-provider");
  await provisionDriverFixture("role-race-owner", ["rides"]);

  const providerResponse = await fetch(`${baseUrl}/api/provider/account`, {
    ...json({ providerId }),
    headers: {
      "content-type": "application/json",
      ...testAuth("role-race-owner").headers,
    },
  });
  assert.equal(providerResponse.status, 409);
  const [providerRows, driverRows] = await Promise.all([
    db
      .select()
      .from(marketplaceProviderAccounts)
      .where(eq(marketplaceProviderAccounts.clerkUserId, testUserId("role-race-owner"))),
    db
      .select()
      .from(marketplaceDriverAccounts)
      .where(eq(marketplaceDriverAccounts.clerkUserId, testUserId("role-race-owner"))),
  ]);
  assert.equal(providerRows.length, 0);
  assert.equal(driverRows.length, 1);

  await db
    .delete(marketplaceProviderAccounts)
    .where(eq(marketplaceProviderAccounts.clerkUserId, testUserId("role-race-owner")));
  await db
    .delete(marketplaceDriverAccounts)
    .where(eq(marketplaceDriverAccounts.clerkUserId, testUserId("role-race-owner")));
});

test("lets an existing Gmail user with stale courier metadata own a provider while preserving separate courier ownership", async () => {
  const gmailOwner = "existing-gmail-provider-owner";
  const courierOwner = "separate-courier-test-owner";
  const gmailUserId = testUserId(gmailOwner);
  const courierUserId = testUserId(courierOwner);
  const courierId = await provisionDriverFixture(courierOwner, ["rides"]);
  const profileInput = {
    name: `Gmail provider ${runId}`,
    kind: "grocery",
    serviceArea: "Sydney CBD",
    contactEmail: `${gmailOwner}-${runId}@gmail.com`,
    contactPhone: "0400000011",
    isOpen: true,
    services: ["Grocery delivery"],
    offerings: [{
      name: "Gmail owner grocery pack",
      description: "Role-isolation regression fixture",
      category: "Grocery",
      price: 21,
    }],
  };
  const staleCourierMetadata = testAuth(gmailOwner, "driver");

  const createdResponse = await fetch(`${baseUrl}/api/provider/profile`, {
    ...json(profileInput),
    headers: {
      "content-type": "application/json",
      ...staleCourierMetadata.headers,
    },
  });
  const createdText = await createdResponse.text();
  assert.equal(createdResponse.status, 201, createdText);
  const created = JSON.parse(createdText) as {
    providerId: string;
    kind: string;
    status: string;
  };
  assert.equal(created.kind, "grocery");
  assert.equal(created.status, "pending_review");

  const [gmailProviderRows, gmailCourierRows, separateCourierRows] =
    await Promise.all([
      db
        .select()
        .from(marketplaceProviderAccounts)
        .where(eq(marketplaceProviderAccounts.clerkUserId, gmailUserId)),
      db
        .select()
        .from(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.clerkUserId, gmailUserId)),
      db
        .select()
        .from(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.clerkUserId, courierUserId)),
    ]);
  assert.equal(gmailProviderRows.length, 1);
  assert.equal(gmailProviderRows[0]?.providerId, created.providerId);
  assert.equal(gmailCourierRows.length, 0);
  assert.equal(separateCourierRows.length, 1);
  assert.equal(separateCourierRows[0]?.driverId, courierId);

  const loadedProvider = await request<{ providerId: string }>(
    "/api/provider/profile",
    staleCourierMetadata,
  );
  assert.equal(loadedProvider.providerId, created.providerId);

  const duplicateProvider = await fetch(`${baseUrl}/api/provider/profile`, {
    ...json(profileInput),
    headers: {
      "content-type": "application/json",
      ...staleCourierMetadata.headers,
    },
  });
  assert.equal(duplicateProvider.status, 409);

  const gmailCourierAttempt = await fetch(`${baseUrl}/api/driver/profile`, {
    ...json({
      name: "Conflicting Gmail courier",
      serviceArea: "Sydney CBD",
      contactEmail: profileInput.contactEmail,
      contactPhone: "0400000011",
      vehicle: "Test vehicle",
      registration: `GM-${runId.slice(0, 8)}`,
      services: ["rides"],
      available: false,
      transportRequirementsAcknowledged: true,
    }),
    headers: {
      "content-type": "application/json",
      ...staleCourierMetadata.headers,
    },
  });
  assert.equal(gmailCourierAttempt.status, 403);

  const courierProviderAttempt = await fetch(
    `${baseUrl}/api/provider/profile`,
    {
      ...json({ ...profileInput, name: `Courier conflict ${runId}` }),
      headers: {
        "content-type": "application/json",
        ...testAuth(courierOwner, "customer").headers,
      },
    },
  );
  assert.equal(courierProviderAttempt.status, 403);

  const courierQueue = await fetch(`${baseUrl}/api/orders?scope=driver`, {
    headers: testAuth(courierOwner, "driver").headers,
  });
  assert.equal(courierQueue.status, 200);
  const providerQueueBeforeApproval = await fetch(
    `${baseUrl}/api/orders?scope=provider`,
    { headers: staleCourierMetadata.headers },
  );
  assert.equal(providerQueueBeforeApproval.status, 403);
});

test("ignores only the dormant historical courier link seen on the production Gmail customer path", async () => {
  const gmailOwner = "production-gmail-customer-path";
  const gmailUserId = testUserId(gmailOwner);
  const separateCourierOwner = "production-separate-courier-path";
  await provisionDriverFixture(separateCourierOwner, ["rides"]);
  const dormantHistoricalDriverId = `driver-historical-${runId}`;
  createdDriverProfileIds.push(dormantHistoricalDriverId);
  await db.insert(marketplaceDriverProfiles).values({
    driverId: dormantHistoricalDriverId,
    name: "Historical placeholder",
    serviceArea: "Sydney",
    contactEmail: "placeholder@historical.nabya.invalid",
    contactPhone: "historical-placeholder",
    vehicle: "Historical placeholder",
    registration: `HIST-${runId.slice(0, 8)}`,
    services: ["rides"],
    available: false,
    transportRequirementsAcknowledged: false,
    status: "pending_review",
  });

  await db.insert(marketplaceDriverAccounts).values({
    clerkUserId: gmailUserId,
    driverId: dormantHistoricalDriverId,
    status: "active",
  });

  try {
    const customerAuth = testAuth(gmailOwner, "customer");
    const profileInput = {
      name: `Production Gmail provider ${runId}`,
      kind: "grocery",
      serviceArea: "Sydney CBD",
      contactEmail: `${gmailOwner}-${runId}@gmail.com`,
      contactPhone: "0400000012",
      isOpen: false,
      services: ["Grocery delivery"],
      offerings: [{
        name: "Production Gmail grocery pack",
        description: "Dormant historical ownership regression fixture",
        category: "Grocery",
        price: 22,
      }],
    };

    const createdResponse = await fetch(`${baseUrl}/api/provider/profile`, {
      ...json(profileInput),
      headers: {
        "content-type": "application/json",
        ...customerAuth.headers,
      },
    });
    const createdText = await createdResponse.text();
    assert.equal(createdResponse.status, 201, createdText);
    const created = JSON.parse(createdText) as { providerId: string };

    const [providerOwnership, preservedHistoricalLink] = await Promise.all([
      db
        .select()
        .from(marketplaceProviderAccounts)
        .where(eq(marketplaceProviderAccounts.clerkUserId, gmailUserId)),
      db
        .select()
        .from(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.clerkUserId, gmailUserId)),
    ]);
    assert.equal(providerOwnership.length, 1);
    assert.equal(providerOwnership[0]?.providerId, created.providerId);
    assert.equal(preservedHistoricalLink.length, 1);
    assert.equal(
      preservedHistoricalLink[0]?.driverId,
      dormantHistoricalDriverId,
    );

    const separateCourierBlocked = await fetch(
      `${baseUrl}/api/provider/profile`,
      {
        ...json({ ...profileInput, name: `Blocked courier ${runId}` }),
        headers: {
          "content-type": "application/json",
          ...testAuth(separateCourierOwner, "customer").headers,
        },
      },
    );
    assert.equal(separateCourierBlocked.status, 403);
    assert.deepEqual(await separateCourierBlocked.json(), {
      error: "Courier accounts cannot own providers",
    });

    const duplicateProvider = await fetch(`${baseUrl}/api/provider/profile`, {
      ...json(profileInput),
      headers: {
        "content-type": "application/json",
        ...customerAuth.headers,
      },
    });
    assert.equal(duplicateProvider.status, 409);

    const providerQueueBeforeApproval = await fetch(
      `${baseUrl}/api/orders?scope=provider`,
      { headers: customerAuth.headers },
    );
    assert.equal(providerQueueBeforeApproval.status, 403);
  } finally {
    await db
      .delete(marketplaceDriverAccounts)
      .where(eq(marketplaceDriverAccounts.clerkUserId, gmailUserId));
  }
});

test("keeps dormant historical courier reads compatible with a mismatched same-user acquisition lead", async () => {
  const [existingHistoricalAccounts] = await Promise.all([
    db.select().from(marketplaceDriverAccounts),
  ]);
  const historicalDriver = historicalDriverProfiles.find(({ driverId }) =>
    existingHistoricalAccounts.some((account) => account.driverId === driverId),
  ) ?? historicalDriverProfiles[0];
  assert.ok(historicalDriver, "an immutable historical driver is required");
  const existingAccount = existingHistoricalAccounts.find(
    ({ driverId }) => driverId === historicalDriver.driverId,
  );
  const userId =
    existingAccount?.clerkUserId ??
    testUserId("historical-read-compatibility");
  const driverId = historicalDriver.driverId;
  const [existingProfile] = await db
    .select()
    .from(marketplaceDriverProfiles)
    .where(eq(marketplaceDriverProfiles.driverId, driverId));
  const [existingLead] = await db
    .select()
    .from(marketplaceAcquisitionLeads)
    .where(eq(marketplaceAcquisitionLeads.linkedClerkUserId, userId));
  const leadId = existingLead?.id ?? `ACQ-historical-read-${runId}`;
  try {
    if (existingProfile) {
      await db
        .update(marketplaceDriverProfiles)
        .set({
          name: "Historical read fixture",
          serviceArea: "Sydney",
          contactEmail: "historical-read@example.test",
          contactPhone: "historical-placeholder",
          vehicle: "Historical placeholder",
          registration: `HIST-READ-${runId.slice(0, 6)}`,
          services: ["rides"],
          available: false,
          transportRequirementsAcknowledged: false,
          status: "pending_review",
        })
        .where(eq(marketplaceDriverProfiles.driverId, driverId));
    } else {
      await db.insert(marketplaceDriverProfiles).values({
        driverId,
        name: "Historical read fixture",
        serviceArea: "Sydney",
        contactEmail: "historical-read@example.test",
        contactPhone: "historical-placeholder",
        vehicle: "Historical placeholder",
        registration: `HIST-READ-${runId.slice(0, 6)}`,
        services: ["rides"],
        available: false,
        transportRequirementsAcknowledged: false,
        status: "pending_review",
      });
    }
    if (existingAccount) {
      await db
        .update(marketplaceDriverAccounts)
        .set({
          status: "active",
          stripeAccountId: null,
          stripeAccountStatus: "not_started",
          stripeChargesEnabled: false,
          stripePayoutsEnabled: false,
          stripeDetailsSubmitted: false,
        })
        .where(eq(marketplaceDriverAccounts.clerkUserId, userId));
    } else {
      await db.insert(marketplaceDriverAccounts).values({
        clerkUserId: userId,
        driverId,
        status: "active",
      });
    }
    if (existingLead) {
      await db
        .update(marketplaceAcquisitionLeads)
        .set({
          category: "food",
          stage: "information_submitted",
          source: "regression_test",
          businessName: "Mismatched historical lead",
          normalizedName: `mismatched historical lead ${runId}`,
          linkedClerkUserId: userId,
          linkedDriverId: "different-driver",
          linkedProviderId: "historical-mismatch-provider",
        })
        .where(eq(marketplaceAcquisitionLeads.id, leadId));
    } else {
      await db.insert(marketplaceAcquisitionLeads).values({
        id: leadId,
        category: "food",
        stage: "information_submitted",
        source: "regression_test",
        businessName: "Mismatched historical lead",
        normalizedName: `mismatched historical lead ${runId}`,
        linkedClerkUserId: userId,
        linkedDriverId: "different-driver",
        linkedProviderId: "historical-mismatch-provider",
      });
    }

    const headers = {
      "x-test-user-id": userId,
      "x-test-role": "customer",
    };
    const account = await fetch(`${baseUrl}/api/driver/account`, { headers });
    assert.equal(account.status, 200);
    const profile = await fetch(`${baseUrl}/api/driver/profile`, { headers });
    assert.equal(profile.status, 200);
    assert.equal((await profile.json()).driverId, driverId);
  } finally {
    if (!existingLead) {
      await db
        .delete(marketplaceAcquisitionLeads)
        .where(eq(marketplaceAcquisitionLeads.id, leadId));
    }
    if (existingLead) {
      const { id: _leadId, createdAt: _createdAt, ...leadRestore } =
        existingLead;
      await db
        .update(marketplaceAcquisitionLeads)
        .set(leadRestore)
        .where(eq(marketplaceAcquisitionLeads.id, leadId));
    }
    if (existingAccount) {
      const {
        clerkUserId: _clerkUserId,
        driverId: _driverId,
        ...accountRestore
      } = existingAccount;
      await db
        .update(marketplaceDriverAccounts)
        .set(accountRestore)
        .where(eq(marketplaceDriverAccounts.clerkUserId, userId));
    } else {
      await db
        .delete(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.clerkUserId, userId));
    }
    if (existingProfile) {
      await db
        .update(marketplaceDriverProfiles)
        .set({
          name: existingProfile.name,
          serviceArea: existingProfile.serviceArea,
          contactEmail: existingProfile.contactEmail,
          contactPhone: existingProfile.contactPhone,
          vehicle: existingProfile.vehicle,
          registration: existingProfile.registration,
          services: existingProfile.services,
          available: existingProfile.available,
          transportRequirementsAcknowledged:
            existingProfile.transportRequirementsAcknowledged,
          status: existingProfile.status,
          updatedAt: existingProfile.updatedAt,
        })
        .where(eq(marketplaceDriverProfiles.driverId, driverId));
    } else {
      await db
        .delete(marketplaceDriverProfiles)
        .where(eq(marketplaceDriverProfiles.driverId, driverId));
    }
  }
});

test("keeps non-historical courier acquisition mismatches strict on read paths", async () => {
  const userId = testUserId("non-historical-read-boundary");
  const driverId = `driver-nonhistorical-read-${runId}`;
  const leadId = `ACQ-nonhistorical-read-${runId}`;
  createdDriverProfileIds.push(driverId);
  createdAcquisitionLeadIds.push(leadId);
  await db.insert(marketplaceDriverProfiles).values({
    driverId,
    name: "Current courier",
    serviceArea: "Sydney",
    contactEmail: `${userId}@example.test`,
    contactPhone: "0400000013",
    vehicle: "Current vehicle",
    registration: `CURR-${runId.slice(0, 6)}`,
    services: ["rides"],
    available: false,
    transportRequirementsAcknowledged: false,
    status: "pending_review",
  });
  await db.insert(marketplaceDriverAccounts).values({
    clerkUserId: userId,
    driverId,
    status: "active",
  });
  await db.insert(marketplaceAcquisitionLeads).values({
    id: leadId,
    category: "food",
    stage: "information_submitted",
    source: "regression_test",
    businessName: "Mismatched current lead",
    normalizedName: "mismatched current lead",
    linkedClerkUserId: userId,
    linkedDriverId: "different-driver",
  });

  const headers = {
    "x-test-user-id": userId,
    "x-test-role": "customer",
  };
  const account = await fetch(`${baseUrl}/api/driver/account`, { headers });
  assert.equal(account.status, 409);
  const profile = await fetch(`${baseUrl}/api/driver/profile`, { headers });
  assert.equal(profile.status, 409);
});

test(
  "limits dashboard and commission controls to admin identities",
  async () => {
    const unauthenticatedDashboard = await fetch(
      `${baseUrl}/api/dashboard/summary`,
    );
    assert.equal(unauthenticatedDashboard.status, 401);

    const deniedRoles = [
      ["customer", "admin-regression-customer"],
      ["provider", "provider-owner-a"],
    ] as const;
    for (const [role, userId] of deniedRoles) {
      const dashboard = await fetch(`${baseUrl}/api/dashboard/summary`, {
        ...testAuth(userId, role),
      });
      assert.equal(dashboard.status, 404);
      assert.deepEqual(await dashboard.json(), { error: "Not found" });

      const commission = await fetch(`${baseUrl}/api/settings/commission`, {
        ...patchJson({ commission: 12 }),
        ...testAuth(userId, role),
      });
      assert.equal(commission.status, 404);
      assert.deepEqual(await commission.json(), { error: "Not found" });
    }

    const adminDashboard = await request<{
      totalTransactions: number;
      commissionEarned: number;
    }>("/api/dashboard/summary", testAuth("admin-regression-admin", "admin"));
    assert.equal(typeof adminDashboard.totalTransactions, "number");
    assert.equal(typeof adminDashboard.commissionEarned, "number");

    const updated = await request<{ commission: number }>(
      "/api/settings/commission",
      {
        ...patchJson({ commission: 12 }),
        ...testAuth("admin-regression-admin", "admin"),
      },
    );
    assert.equal(updated.commission, 12);
    await request("/api/settings/commission", {
      ...patchJson({ commission: originalCommission }),
      ...testAuth("admin-regression-admin", "admin"),
    });
  },
  { timeout: 60_000 },
);

test(
  "secures courier ownership and completes an assigned READY delivery",
  async () => {
    const unauthenticated = await fetch(`${baseUrl}/api/driver/account`);
    assert.equal(unauthenticated.status, 401);
    await provisionProviderFixture("provider-owner-a");
    const firstDriver = {
      id: await provisionDriverFixture("driver-owner-a", [
        "food", "pharmacy", "grocery", "parcel", "laundry", "shopping", "rides",
      ]),
    };
    const secondDriver = {
      id: await provisionDriverFixture("driver-owner-b", [
        "food", "pharmacy", "grocery", "parcel", "laundry", "shopping", "rides",
      ]),
    };

    const bootstrap = await request<{
      restaurants: Array<{ id: string; name: string; deliveryFee: number }>;
      menu: Array<{ id: string; restaurantId: string; name: string; price: number }>;
      marketplaceProviders: Array<{
        id: string;
        name: string;
        kind: string;
        deliveryFee: number;
      }>;
      marketplaceItems: Array<{
        id: string;
        name: string;
        kind: string;
        providerId: string;
        category: string;
        price: number;
      }>;
    }>("/api/bootstrap");
    const providerAccount = await request<{
      provider: { id: string } | null;
    }>("/api/provider/account", testAuth("provider-owner-a", "provider"));
    const restaurant = bootstrap.restaurants.find(
      ({ id }) => id === providerAccount.provider?.id,
    );
    const item = bootstrap.menu.find(
      (candidate) => candidate.restaurantId === restaurant?.id,
    );
    assert.ok(firstDriver);
    assert.ok(secondDriver);
    assert.ok(restaurant);
    assert.ok(item);

    const firstAccount = await request<{
      driver: { id: string; name: string; services: string[] } | null;
      availableDrivers: Array<{ id: string }>;
    }>("/api/driver/account", testAuth("driver-owner-a", "driver"));
    assert.equal(firstAccount.driver?.id, firstDriver.id);
    const secondAccount = await request<{
      driver: { id: string } | null;
    }>("/api/driver/account", testAuth("driver-owner-b", "driver"));
    assert.equal(secondAccount.driver?.id, secondDriver.id);

    const driverAdminAccess = await fetch(
      `${baseUrl}/api/dashboard/summary`,
      testAuth("driver-owner-a", "driver"),
    );
    assert.equal(driverAdminAccess.status, 404);
    const driverProviderClaim = await fetch(`${baseUrl}/api/provider/account`, {
      ...json({ providerId: restaurant.id }),
      headers: {
        "content-type": "application/json",
        ...testAuth("driver-owner-a", "driver").headers,
      },
    });
    assert.equal(driverProviderClaim.status, 403);

    const order = await request<{
      id: string;
      status: string;
      driver: { id: string } | null;
    }>("/api/orders", {
      ...json({
        kind: "food",
        providerId: restaurant.id,
        providerName: restaurant.name,
        items: [{ id: item.id, name: item.name, price: item.price, quantity: 1 }],
        address: "NABYA courier lifecycle address",
        deliveryFee: restaurant.deliveryFee,
      }),
      ...testAuth("driver-flow-customer"),
    });
    createdOrderIds.push(order.id);
    await activateTestPayment("order", order.id, "driver-flow-customer", "driver-flow");

    const accepted = await request<typeof order>(
      `/api/requests/${order.id}/decision`,
      {
        ...patchJson({ decision: "accept" }),
        ...testAuth("provider-owner-a", "provider", restaurant.id),
      },
    );
    assert.equal(accepted.driver, null);
    await request(`/api/orders/${order.id}/status`, {
      ...patchJson({ status: "preparing" }),
      ...testAuth("provider-owner-a", "provider", restaurant.id),
    });
    const ready = await request<typeof order>(
      `/api/orders/${order.id}/status`,
      {
        ...patchJson({ status: "ready" }),
        ...testAuth("provider-owner-a", "provider", restaurant.id),
      },
    );
    assert.equal(ready.status, "ready");

    const tradesProvider = bootstrap.marketplaceProviders.find(
      (provider) => provider.kind === "trades",
    );
    const tradesItem = bootstrap.marketplaceItems.find(
      (candidate) => candidate.kind === "trades",
    );
    assert.ok(tradesProvider);
    assert.ok(tradesItem);
    const ineligibleOrder = await request<{ id: string }>("/api/orders", {
      ...json({
        kind: "trades",
        providerId: tradesProvider.id,
        providerName: tradesProvider.name,
        items: [
          {
            id: tradesItem.id,
            name: tradesItem.name,
            price: tradesItem.price,
            quantity: 1,
          },
        ],
        address: "NABYA courier exclusion address",
        deliveryFee: tradesProvider.deliveryFee,
        tradeCategory: tradesItem.category,
      }),
      ...testAuth("driver-flow-customer"),
    });
    createdOrderIds.push(ineligibleOrder.id);

    const driverOrders = await request<Array<{
      id: string;
      status: string;
      address?: string;
    }>>(
      "/api/orders?scope=driver",
      testAuth("driver-owner-a", "driver"),
    );
    assert.equal(driverOrders.some(({ id }) => id === order.id), true);
    assert.equal(driverOrders.find(({ id }) => id === order.id)?.status, "ready");
    assert.equal(
      driverOrders.find(({ id }) => id === order.id)?.address,
      undefined,
      "unclaimed delivery offers must redact the customer address",
    );
    assert.equal(driverOrders.some(({ id }) => id === ineligibleOrder.id), false);

    const otherDriverOrders = await request<Array<{ id: string }>>(
      "/api/orders?scope=driver",
      testAuth("driver-owner-b", "driver"),
    );
    assert.equal(otherDriverOrders.some(({ id }) => id === order.id), true);

    const claimed = await request<typeof order>(
      `/api/requests/${order.id}/decision`,
      {
        ...patchJson({ decision: "accept" }),
        ...testAuth("driver-owner-a", "driver"),
      },
    );
    assert.equal(claimed.driver?.id, firstDriver.id);
    assert.equal(claimed.status, "ready");

    const otherDriverAfterClaim = await request<Array<{ id: string }>>(
      "/api/orders?scope=driver",
      testAuth("driver-owner-b", "driver"),
    );
    assert.equal(otherDriverAfterClaim.some(({ id }) => id === order.id), false);
    const crossCourierPickup = await fetch(
      `${baseUrl}/api/orders/${order.id}/status`,
      {
        ...patchJson({ status: "picked_up" }),
        headers: {
          "content-type": "application/json",
          ...testAuth("driver-owner-b", "driver").headers,
        },
      },
    );
    assert.equal(crossCourierPickup.status, 404);

    const pickedUp = await request<typeof order>(
      `/api/orders/${order.id}/status`,
      {
        ...patchJson({ status: "picked_up" }),
        ...testAuth("driver-owner-a", "driver"),
      },
    );
    assert.equal(pickedUp.status, "picked_up");
    const inTransit = await request<typeof order>(
      `/api/orders/${order.id}/status`,
      {
        ...patchJson({ status: "in_transit" }),
        ...testAuth("driver-owner-a", "driver"),
      },
    );
    assert.equal(inTransit.status, "in_transit");
    const delivered = await request<typeof order>(
      `/api/orders/${order.id}/status`,
      {
        ...patchJson({ status: "delivered" }),
        ...testAuth("driver-owner-a", "driver"),
      },
    );
    assert.equal(delivered.status, "delivered");

    const customerOrders = await request<Array<{ id: string; status: string }>>(
      "/api/orders?scope=customer",
      testAuth("driver-flow-customer"),
    );
    assert.equal(
      customerOrders.find(({ id }) => id === order.id)?.status,
      "delivered",
    );
  },
  { timeout: 60_000 },
);

test(
  "routes Parcel directly to eligible couriers with one atomic claim",
  async () => {
    await provisionDriverFixture("driver-owner-a", [
      "food", "pharmacy", "grocery", "parcel", "laundry", "shopping", "rides",
    ]);
    await provisionDriverFixture("driver-owner-b", [
      "food", "pharmacy", "grocery", "parcel", "laundry", "shopping", "rides",
    ]);
    const bootstrap = await request<{
      marketplaceProviders: Array<{
        id: string;
        name: string;
        kind: string;
        deliveryFee: number;
      }>;
      marketplaceItems: Array<{
        id: string;
        name: string;
        kind: string;
        providerId: string;
        price: number;
      }>;
    }>("/api/bootstrap");
    const provider = bootstrap.marketplaceProviders.find(
      (candidate) => candidate.kind === "parcel",
    );
    const item = bootstrap.marketplaceItems.find(
      (candidate) =>
        candidate.kind === "parcel" && candidate.providerId === provider?.id,
    );
    assert.ok(provider);
    assert.ok(item);

    const parcel = await request<{
      id: string;
      status: string;
      total: number;
      pickupAddress: string;
      deliveryAddress: string;
      driver: null;
    }>("/api/orders", {
      ...json({
        kind: "parcel",
        providerId: provider.id,
        providerName: provider.name,
        items: [{ id: item.id, name: item.name, price: item.price, quantity: 1 }],
        address: "NABYA Parcel customer address",
        pickupAddress: "NABYA Parcel pickup",
        deliveryAddress: "NABYA Parcel drop-off",
        description: "Atomic Parcel regression",
        parcelSize: "small",
        deliveryFee: provider.deliveryFee,
      }),
      ...testAuth("parcel-routing-customer"),
    });
    createdOrderIds.push(parcel.id);
    assert.equal(parcel.status, "awaiting_payment");
    assert.equal(parcel.driver, null);
    await activateTestPayment("order", parcel.id, "parcel-routing-customer", "parcel-routing");

    const directProviderDecision = await fetch(
      `${baseUrl}/api/requests/${parcel.id}/decision`,
      {
        ...patchJson({ decision: "accept" }),
        headers: {
          "content-type": "application/json",
          ...testAuth("lifecycle-admin", "admin").headers,
        },
      },
    );
    assert.equal(directProviderDecision.status, 409);

    for (const owner of ["driver-owner-a", "driver-owner-b"]) {
      const offers = await request<
        Array<{
          id: string;
          address?: string;
          pickupAddress?: string;
          deliveryAddress?: string;
          description?: string;
        }>
      >("/api/orders?scope=driver", testAuth(owner, "driver"));
      const offer = offers.find(({ id }) => id === parcel.id);
      assert.ok(offer, `Parcel was not visible to ${owner}`);
      assert.equal(offer.address, undefined);
      assert.equal(offer.pickupAddress, undefined);
      assert.equal(offer.deliveryAddress, undefined);
      assert.equal(offer.description, undefined);
    }

    const claim = (owner: string) =>
      fetch(`${baseUrl}/api/requests/${parcel.id}/decision`, {
        ...patchJson({ decision: "accept" }),
        headers: {
          "content-type": "application/json",
          ...testAuth(owner, "driver").headers,
        },
      });
    const attempts = await Promise.all([
      claim("driver-owner-a"),
      claim("driver-owner-b"),
    ]);
    assert.deepEqual(
      attempts.map(({ status }) => status).sort(),
      [200, 409],
    );
    const winningIndex = attempts.findIndex(({ status }) => status === 200);
    const winner =
      winningIndex === 0 ? "driver-owner-a" : "driver-owner-b";
    const loser =
      winner === "driver-owner-a" ? "driver-owner-b" : "driver-owner-a";
    const claimed = (await attempts[winningIndex].json()) as {
      driver: { id: string };
      pickupAddress: string;
      deliveryAddress: string;
    };
    assert.ok(claimed.driver.id);
    assert.equal(claimed.pickupAddress, "NABYA Parcel pickup");
    assert.equal(claimed.deliveryAddress, "NABYA Parcel drop-off");

    const loserOrders = await request<Array<{ id: string }>>(
      "/api/orders?scope=driver",
      testAuth(loser, "driver"),
    );
    assert.equal(loserOrders.some(({ id }) => id === parcel.id), false);

    for (const status of ["picked_up", "in_transit", "delivered"]) {
      const updated = await request<{ status: string }>(
        `/api/orders/${parcel.id}/status`,
        {
          ...patchJson({ status }),
          ...testAuth(winner, "driver"),
        },
      );
      assert.equal(updated.status, status);
    }

    const customerHistory = await request<
      Array<{ id: string; status: string; total: number }>
    >("/api/orders?scope=customer", testAuth("parcel-routing-customer"));
    const completed = customerHistory.find(({ id }) => id === parcel.id);
    assert.equal(completed?.status, "delivered");
    assert.equal(completed?.total, parcel.total);
    const otherCustomerHistory = await request<Array<{ id: string }>>(
      "/api/orders?scope=customer",
      testAuth("parcel-routing-other-customer"),
    );
    assert.equal(otherCustomerHistory.some(({ id }) => id === parcel.id), false);
  },
  { timeout: 60_000 },
);

test(
  "verifies every delivery category handoff and excludes Trades from courier queues",
  async () => {
    const bootstrap = await request<{
      restaurants: Array<{ id: string; name: string; deliveryFee: number }>;
      pharmacies: Array<{ id: string; name: string; deliveryFee: number }>;
      marketplaceProviders: Array<{
        id: string;
        name: string;
        kind: string;
        deliveryFee: number;
      }>;
      menu: Array<{ id: string; restaurantId: string; name: string; price: number }>;
      products: Array<{ id: string; name: string; price: number }>;
      marketplaceItems: Array<{
        id: string;
        name: string;
        kind: string;
        providerId: string;
        price: number;
        category?: string;
      }>;
    }>("/api/bootstrap");
    const restaurant = bootstrap.restaurants[0];
    const pharmacy = bootstrap.pharmacies[0];
    assert.ok(restaurant);
    assert.ok(pharmacy);
    const providerFor = (kind: string) => {
      const provider = bootstrap.marketplaceProviders.find(
        (candidate) => candidate.kind === kind,
      );
      assert.ok(provider, `missing ${kind} provider`);
      return provider;
    };
    const itemFor = (kind: string) => {
      const provider = providerFor(kind);
      const item = bootstrap.marketplaceItems.find(
        (candidate) =>
          candidate.kind === kind && candidate.providerId === provider.id,
      );
      assert.ok(item, `missing ${kind} catalog item`);
      return item;
    };
    const foodItem = bootstrap.menu.find(
      (candidate) => candidate.restaurantId === restaurant.id,
    );
    assert.ok(foodItem);
    const inputs = [
      { kind: "food", provider: restaurant, item: foodItem },
      { kind: "pharmacy", provider: pharmacy, item: bootstrap.products[0] },
      ...["grocery", "parcel", "laundry", "shopping", "trades"].map((kind) => ({
        kind,
        provider: providerFor(kind),
        item: itemFor(kind),
      })),
    ];
    const ordersByKind = new Map<string, { id: string; total: number }>();
    for (const input of inputs) {
      assert.ok(input.item);
      const order = await request<{ id: string; total: number }>("/api/orders", {
        ...json({
          kind: input.kind,
          providerId: input.provider.id,
          providerName: input.provider.name,
          items: [{
            id: input.item.id,
            name: input.item.name,
            price: input.item.price,
            quantity: 1,
          }],
          address: `NABYA ${input.kind} handoff address`,
          deliveryFee: input.provider.deliveryFee,
          ...(input.kind === "parcel"
            ? {
                pickupAddress: "NABYA matrix parcel pickup",
                deliveryAddress: "NABYA matrix parcel drop-off",
                description: "Matrix parcel",
                parcelSize: "small",
              }
            : {}),
          ...(input.kind === "laundry"
            ? { pickupAddress: "NABYA matrix laundry pickup" }
            : {}),
          ...(input.kind === "trades"
            ? { tradeCategory: input.item.category }
            : {}),
        }),
        ...testAuth("handoff-customer"),
      });
      createdOrderIds.push(order.id);
      await activateTestPayment("order", order.id, "handoff-customer", `handoff-${input.kind}`);
      ordersByKind.set(input.kind, order);
    }

    for (const kind of ["food", "grocery", "laundry", "shopping", "trades"]) {
      const order = ordersByKind.get(kind)!;
      const decision = await request<{ status: string }>(
        `/api/requests/${order.id}/decision`,
        {
          ...patchJson({ decision: "accept" }),
          ...testAuth("lifecycle-admin", "admin"),
        },
      );
      assert.equal(decision.status, "accepted");
    }
    const pharmacyOrder = ordersByKind.get("pharmacy")!;
    await request(`/api/requests/${pharmacyOrder.id}/decision`, {
      ...patchJson({ decision: "review" }),
      ...testAuth("lifecycle-admin", "admin"),
    });
    await request(`/api/requests/${pharmacyOrder.id}/decision`, {
      ...patchJson({ decision: "accept" }),
      ...testAuth("lifecycle-admin", "admin"),
    });

    const providerReady = ["food", "pharmacy", "grocery", "shopping"];
    for (const kind of providerReady) {
      const order = ordersByKind.get(kind)!;
      await request(`/api/orders/${order.id}/status`, {
        ...patchJson({ status: "preparing" }),
        ...testAuth("lifecycle-admin", "admin"),
      });
      await request(`/api/orders/${order.id}/status`, {
        ...patchJson({ status: "ready" }),
        ...testAuth("lifecycle-admin", "admin"),
      });
    }
    const laundry = ordersByKind.get("laundry")!;
    await request(`/api/orders/${laundry.id}/status`, {
      ...patchJson({ status: "pickup_ready" }),
      ...testAuth("lifecycle-admin", "admin"),
    });

    const courierOrders = await request<
      Array<{ id: string; kind: string; address?: string }>
    >("/api/orders?scope=driver", testAuth("driver-owner-b", "driver"));
    for (const kind of ["food", "pharmacy", "grocery", "parcel", "laundry", "shopping"]) {
      const order = ordersByKind.get(kind)!;
      const offer = courierOrders.find(({ id }) => id === order.id);
      assert.ok(offer, `${kind} was not offered to an eligible courier`);
      assert.equal(offer.address, undefined);
      const claimed = await request<{ driver: { id: string } }>(
        `/api/requests/${order.id}/decision`,
        {
          ...patchJson({ decision: "accept" }),
          ...testAuth("driver-owner-b", "driver"),
        },
      );
      assert.ok(claimed.driver.id);
    }
    const trades = ordersByKind.get("trades")!;
    assert.equal(courierOrders.some(({ id }) => id === trades.id), false);

    for (const kind of ["food", "pharmacy", "grocery", "shopping"]) {
      const order = ordersByKind.get(kind)!;
      for (const status of ["picked_up", "in_transit", "delivered"]) {
        const updated = await request<{ status: string }>(
          `/api/orders/${order.id}/status`,
          {
            ...patchJson({ status }),
            ...testAuth("driver-owner-b", "driver"),
          },
        );
        assert.equal(updated.status, status);
      }
    }
    const parcel = ordersByKind.get("parcel")!;
    for (const status of ["picked_up", "in_transit", "delivered"]) {
      const updated = await request<{ status: string }>(
        `/api/orders/${parcel.id}/status`,
        {
          ...patchJson({ status }),
          ...testAuth("driver-owner-b", "driver"),
        },
      );
      assert.equal(updated.status, status);
    }
    await request(`/api/orders/${laundry.id}/status`, {
      ...patchJson({ status: "picked_up" }),
      ...testAuth("driver-owner-b", "driver"),
    });
    await request(`/api/orders/${laundry.id}/status`, {
      ...patchJson({ status: "at_provider" }),
      ...testAuth("driver-owner-b", "driver"),
    });
    await request(`/api/orders/${laundry.id}/status`, {
      ...patchJson({ status: "preparing" }),
      ...testAuth("lifecycle-admin", "admin"),
    });
    await request(`/api/orders/${laundry.id}/status`, {
      ...patchJson({ status: "ready" }),
      ...testAuth("lifecycle-admin", "admin"),
    });
    for (const status of ["return_picked_up", "returning", "delivered"]) {
      const updated = await request<{ status: string }>(
        `/api/orders/${laundry.id}/status`,
        {
          ...patchJson({ status }),
          ...testAuth("driver-owner-b", "driver"),
        },
      );
      assert.equal(updated.status, status);
    }
    const history = await request<Array<{ id: string; status: string }>>(
      "/api/orders?scope=customer",
      testAuth("handoff-customer"),
    );
    for (const kind of ["food", "pharmacy", "grocery", "parcel", "laundry", "shopping"]) {
      assert.equal(
        history.find(({ id }) => id === ordersByKind.get(kind)!.id)?.status,
        "delivered",
      );
    }
  },
  { timeout: 60_000 },
);

test(
  "keeps customer orders and rides private while preserving provider scope",
  async () => {
    const unauthenticated = await fetch(`${baseUrl}/api/orders`);
    assert.equal(unauthenticated.status, 401);
    const unauthenticatedRides = await fetch(`${baseUrl}/api/rides`);
    assert.equal(unauthenticatedRides.status, 401);

    const privacyProviderId = await provisionProviderFixture(
      "privacy-provider",
      "food",
      "Meals",
    );
    const bootstrap = await request<{
      restaurants: Array<{
        id: string;
        name: string;
        deliveryFee: number;
      }>;
      menu: Array<{
        id: string;
        restaurantId: string;
        name: string;
        price: number;
      }>;
    }>("/api/bootstrap");
    const restaurant = bootstrap.restaurants.find(
      ({ id }) => id === privacyProviderId,
    );
    const item = bootstrap.menu.find(
      (candidate) => candidate.restaurantId === restaurant?.id,
    );
    assert.ok(restaurant);
    assert.ok(item);

    const orderPayload = {
      kind: "food",
      providerId: restaurant.id,
      providerName: restaurant.name,
      items: [{ id: item.id, name: item.name, price: item.price, quantity: 1 }],
      address: "NABYA authorization test address",
      deliveryFee: restaurant.deliveryFee,
    };
    const orderA = await request<{ id: string }>(
      "/api/orders",
      { ...json(orderPayload), ...testAuth("customer-a") },
    );
    const orderB = await request<{ id: string }>(
      "/api/orders",
      { ...json(orderPayload), ...testAuth("customer-b") },
    );
    createdOrderIds.push(orderA.id, orderB.id);
    const unpaidAdminOrderDecision = await fetch(
      `${baseUrl}/api/requests/${orderB.id}/decision`,
      {
        ...patchJson({ decision: "accept" }),
        headers: {
          "content-type": "application/json",
          ...testAuth("privacy-admin", "admin").headers,
        },
      },
    );
    assert.equal(unpaidAdminOrderDecision.status, 404);
    await activateTestPayment("order", orderA.id, "customer-a", "privacy-a");
    assert.equal("customerId" in orderA, false);
    assert.equal("customerId" in orderB, false);

    await request(`/api/requests/${orderA.id}/decision`, {
      ...patchJson({ decision: "accept" }),
      ...testAuth("privacy-admin", "admin"),
    });
    let completedOrderA = { id: orderA.id, status: "accepted" };
    for (const status of ["preparing", "ready", "picked_up", "delivered"]) {
      completedOrderA = await request<{ id: string; status: string }>(
        `/api/orders/${orderA.id}/status`,
        {
          ...patchJson({ status }),
          ...testAuth("privacy-admin", "admin"),
        },
      );
    }
    completedOrderA = await request<{ id: string; status: string }>(
      `/api/orders/${orderA.id}/status`,
      {
        ...patchJson({ status: "completed" }),
        ...testAuth("privacy-admin", "admin"),
      },
    );
    assert.equal(completedOrderA.status, "completed");

    const ordersA = await request<Array<{ id: string }>>(
      "/api/orders?scope=customer",
      testAuth("customer-a"),
    );
    const ordersB = await request<Array<{ id: string }>>(
      "/api/orders?scope=customer",
      testAuth("customer-b"),
    );
    assert.deepEqual(
      ordersA
        .filter(({ id }) => [orderA.id, orderB.id].includes(id))
        .map(({ id }) => id),
      [orderA.id],
    );
    assert.deepEqual(
      ordersB
        .filter(({ id }) => [orderA.id, orderB.id].includes(id))
        .map(({ id }) => id),
      [orderB.id],
    );
    const filteredOrdersA = await request<Array<{ id: string }>>(
      `/api/orders?providerId=${encodeURIComponent(restaurant.id)}`,
      testAuth("customer-a"),
    );
    assert.deepEqual(
      filteredOrdersA
        .filter(({ id }) => [orderA.id, orderB.id].includes(id))
        .map(({ id }) => id),
      [orderA.id],
    );
    const crossAccountOrderUpdate = await fetch(
      `${baseUrl}/api/orders/${orderB.id}/status`,
      {
        ...patchJson({ status: "cancelled" }),
        headers: {
          "content-type": "application/json",
          ...testAuth("customer-a").headers,
        },
      },
    );
    assert.equal(crossAccountOrderUpdate.status, 404);

    const providerOrders = await request<Array<{
      id: string;
      providerEarnings?: number;
      customerId?: string;
      commission?: number;
      driverEarnings?: number;
    }>>(
      `/api/orders?providerId=${encodeURIComponent(restaurant.id)}`,
      testAuth("privacy-provider", "provider", restaurant.id),
    );
    const providerOrderIds = new Set(providerOrders.map(({ id }) => id));
    assert.equal(providerOrderIds.has(orderA.id), true);
    assert.equal(providerOrderIds.has(orderB.id), false);
    assert.equal(typeof providerOrders[0]?.providerEarnings, "number");
    assert.equal(providerOrders.some((order) => "customerId" in order), false);
    assert.equal(providerOrders.some((order) => "commission" in order), false);
    assert.equal(providerOrders.some((order) => "driverEarnings" in order), false);

    for (const options of [
      testAuth("privacy-provider", "provider", restaurant.id),
      testAuth("driver-owner-a", "driver"),
    ]) {
      const deniedOrder = await fetch(`${baseUrl}/api/orders`, {
        ...json(orderPayload),
        headers: {
          "content-type": "application/json",
          ...options.headers,
        },
      });
      assert.equal(deniedOrder.status, 403);
    }

    const ridePayload = {
      pickup: "NABYA authorization pickup",
      destination: "NABYA authorization destination",
      distance: 3.2,
      duration: "12 mins",
      fare: 18,
    };
    const rideA = await request<{ id: string }>(
      "/api/rides",
      { ...json(ridePayload), ...testAuth("customer-a") },
    );
    const rideB = await request<{ id: string }>(
      "/api/rides",
      { ...json(ridePayload), ...testAuth("customer-b") },
    );
    createdRideIds.push(rideA.id, rideB.id);
    const unpaidAdminRideDecision = await fetch(
      `${baseUrl}/api/requests/${rideB.id}/decision`,
      {
        ...patchJson({ decision: "accept" }),
        headers: {
          "content-type": "application/json",
          ...testAuth("privacy-admin", "admin").headers,
        },
      },
    );
    assert.equal(unpaidAdminRideDecision.status, 404);
    await activateTestPayment("ride", rideA.id, "customer-a", "privacy-ride-a");
    assert.equal("customerId" in rideA, false);
    assert.equal("customerId" in rideB, false);
    for (const options of [
      testAuth("provider-owner-a", "provider", restaurant.id),
      testAuth("driver-owner-a", "driver"),
    ]) {
      const deniedRide = await fetch(`${baseUrl}/api/rides`, {
        ...json(ridePayload),
        headers: {
          "content-type": "application/json",
          ...options.headers,
        },
      });
      assert.equal(deniedRide.status, 403);
    }
    const courierOffers = await request<
      Array<Record<string, unknown> & { id: string; driverEarnings?: number }>
    >("/api/rides", testAuth("driver-owner-a", "driver"));
    const rideOffer = courierOffers.find(({ id }) => id === rideA.id);
    assert.ok(rideOffer);
    assert.equal("pickup" in rideOffer, false);
    assert.equal("destination" in rideOffer, false);
    assert.equal("customerId" in rideOffer, false);
    assert.equal("commission" in rideOffer, false);
    assert.equal(typeof rideOffer.driverEarnings, "number");
    const crossAccountRideUpdate = await fetch(
      `${baseUrl}/api/rides/${rideB.id}/status`,
      {
        ...patchJson({ status: "cancelled" }),
        headers: {
          "content-type": "application/json",
          ...testAuth("customer-a").headers,
        },
      },
    );
    assert.ok([404, 409].includes(crossAccountRideUpdate.status));

    const ridesA = await request<Array<{ id: string }>>(
      "/api/rides",
      testAuth("customer-a"),
    );
    const ridesB = await request<Array<{ id: string }>>(
      "/api/rides",
      testAuth("customer-b"),
    );
    assert.deepEqual(
      ridesA
        .filter(({ id }) => [rideA.id, rideB.id].includes(id))
        .map(({ id }) => id),
      [rideA.id],
    );
    assert.deepEqual(
      ridesB
        .filter(({ id }) => [rideA.id, rideB.id].includes(id))
        .map(({ id }) => id),
      [rideB.id],
    );
  },
  { timeout: 60_000 },
);

test(
  "allows customer access across all eight services without granting it to operational-only roles",
  async () => {
    const bootstrap = await request<{
      restaurants: Array<{ id: string; name: string; deliveryFee: number }>;
      pharmacies: Array<{ id: string; name: string; deliveryFee: number }>;
      marketplaceProviders: Array<{
        id: string;
        name: string;
        kind: string;
        deliveryFee: number;
      }>;
      menu: Array<{
        id: string;
        restaurantId: string;
        name: string;
        price: number;
      }>;
      products: Array<{
        id: string;
        pharmacyId: string;
        name: string;
        price: number;
      }>;
      marketplaceItems: Array<{
        id: string;
        name: string;
        kind: string;
        providerId: string;
        price: number;
      }>;
    }>("/api/bootstrap");
    const restaurant = bootstrap.restaurants[0];
    const pharmacy = bootstrap.pharmacies[0];
    const restaurantItem = bootstrap.menu.find(
      (item) => item.restaurantId === restaurant?.id,
    );
    const pharmacyItem = bootstrap.products.find(
      (item) => item.pharmacyId === pharmacy?.id,
    );
    assert.ok(restaurant);
    assert.ok(pharmacy);
    assert.ok(restaurantItem);
    assert.ok(pharmacyItem);

    const orderInputs = [
      {
        kind: "food",
        providerId: restaurant.id,
        providerName: restaurant.name,
        item: restaurantItem,
        deliveryFee: restaurant.deliveryFee,
      },
      {
        kind: "pharmacy",
        providerId: pharmacy.id,
        providerName: pharmacy.name,
        item: pharmacyItem,
        deliveryFee: pharmacy.deliveryFee,
      },
      ...["grocery", "parcel", "laundry", "trades", "shopping"].map((kind) => {
        const provider = bootstrap.marketplaceProviders.find(
          (candidate) => candidate.kind === kind,
        );
        const item = bootstrap.marketplaceItems.find(
          (candidate) =>
            candidate.kind === kind && candidate.providerId === provider?.id,
        );
        assert.ok(provider);
        assert.ok(item);
        return {
          kind,
          providerId: provider.id,
          providerName: provider.name,
          item,
          deliveryFee: provider.deliveryFee,
        };
      }),
    ];
    const orderPayload = (input: (typeof orderInputs)[number]) => ({
      kind: input.kind,
      providerId: input.providerId,
      providerName: input.providerName,
      items: [
        {
          id: input.item.id,
          name: input.item.name,
          price: input.item.price,
          quantity: 1,
        },
      ],
      address: "NABYA multi-role authorization address",
      deliveryFee: input.deliveryFee,
      ...(input.kind === "trades"
        ? { tradeCategory: "Electrician" }
        : {}),
      ...(input.kind === "parcel"
        ? {
            pickupAddress: "Circular Quay, Sydney NSW",
            deliveryAddress: "Central Station, Sydney NSW",
            parcelSize: "small",
          }
        : {}),
    });
    const ridePayload = {
      pickup: "Circular Quay, Sydney NSW",
      destination: "Central Station, Sydney NSW",
      distance: 3.2,
      duration: "12 mins",
      fare: 18,
    };

    const customerCapabilities = [
      { label: "customer-only", auth: testAuth("multi-role-customer") },
      {
        label: "yahoo-customer-plus-admin",
        auth: testAuth("yahoo-customer-admin", "admin"),
      },
      {
        label: "customer-plus-provider",
        auth: testAuth("provider-owner-a", "customer"),
      },
      {
        label: "customer-plus-courier",
        auth: testAuth("driver-owner-a", "customer"),
      },
    ];
    const previousCapabilityOrderIds: string[] = [];
    for (const capability of customerCapabilities) {
      const capabilityOrderIds: string[] = [];
      for (const input of orderInputs) {
        const order = await request<{ id: string; kind: string }>(
          "/api/orders",
          {
            ...json(orderPayload(input)),
            ...capability.auth,
          },
        );
        createdOrderIds.push(order.id);
        capabilityOrderIds.push(order.id);
        assert.equal(order.kind, input.kind, capability.label);
      }
      const customerOrderHistory = await request<Array<{ id: string }>>(
        "/api/orders?scope=customer",
        capability.auth,
      );
      assert.equal(
        capabilityOrderIds.every((id) =>
          customerOrderHistory.some((order) => order.id === id),
        ),
        true,
        `${capability.label} could not open its customer order history`,
      );
      assert.equal(
        previousCapabilityOrderIds.some((id) =>
          customerOrderHistory.some((order) => order.id === id),
        ),
        false,
        `${capability.label} could see another customer's orders`,
      );
      previousCapabilityOrderIds.push(...capabilityOrderIds);
      const ride = await request<{ id: string }>("/api/rides", {
        ...json(ridePayload),
        ...capability.auth,
      });
      createdRideIds.push(ride.id);
    }

    const customerAdminDashboard = await fetch(
      `${baseUrl}/api/dashboard/summary`,
      testAuth("yahoo-customer-admin", "admin"),
    );
    assert.equal(customerAdminDashboard.status, 200);

    const operationalOnlyRoles = [
      {
        label: "provider-only",
        auth: testAuth("provider-owner-a", "provider"),
      },
      {
        label: "courier-only",
        auth: testAuth("driver-owner-a", "driver"),
      },
    ];
    for (const operationalRole of operationalOnlyRoles) {
      for (const input of orderInputs) {
        const response = await fetch(`${baseUrl}/api/orders`, {
          ...json(orderPayload(input)),
          headers: {
            "content-type": "application/json",
            ...operationalRole.auth.headers,
          },
        });
        assert.equal(
          response.status,
          403,
          `${operationalRole.label} placed a ${input.kind} order`,
        );
      }
      const response = await fetch(`${baseUrl}/api/rides`, {
        ...json(ridePayload),
        headers: {
          "content-type": "application/json",
          ...operationalRole.auth.headers,
        },
      });
      assert.equal(
        response.status,
        403,
        `${operationalRole.label} requested a ride`,
      );
    }
  },
  { timeout: 60_000 },
);

test("customer receipts cover all services and rides without leaking private or economic data", async () => {
  const customerId = testUserId("receipt-owner");
  const otherCustomerId = testUserId("receipt-other-owner");
  const receiptOrderKinds = [
    "food",
    "pharmacy",
    "grocery",
    "parcel",
    "laundry",
    "trades",
    "shopping",
  ] as const;
  const receiptProviderWithAbn = `receipt-provider-food-${runId}`;
  const receiptDriverId = `receipt-driver-${runId}`;
  const providerLeadId = `ACQ-receipt-provider-${runId}`;
  const driverLeadId = `ACQ-receipt-driver-${runId}`;
  const unverifiedProviderId = `receipt-provider-pharmacy-${runId}`;
  const unverifiedLeadId = `ACQ-receipt-unverified-${runId}`;
  createdAcquisitionLeadIds.push(providerLeadId, driverLeadId, unverifiedLeadId);
  const customerAuth = {
    headers: { "x-test-user-id": customerId, "x-test-role": "customer" },
  };
  const otherCustomerAuth = {
    headers: { "x-test-user-id": otherCustomerId, "x-test-role": "customer" },
  };

  await db.insert(marketplaceAcquisitionLeads).values([
    {
      id: providerLeadId,
      category: "food",
      stage: "active",
      source: "receipt_regression",
      businessName: "Receipt ABN Provider",
      normalizedName: `receipt abn provider ${runId}`,
      linkedProviderId: receiptProviderWithAbn,
      abn: "12 345 678 901",
    },
    {
      id: driverLeadId,
      category: "rides",
      stage: "active",
      source: "receipt_regression",
      businessName: "Receipt ABN Driver",
      normalizedName: `receipt abn driver ${runId}`,
      linkedDriverId: receiptDriverId,
      abn: "98 765 432 109",
    },
    {
      id: unverifiedLeadId,
      category: "pharmacy",
      stage: "active",
      source: "receipt_regression",
      businessName: "Receipt Unverified ABN",
      normalizedName: `receipt unverified abn ${runId}`,
      linkedProviderId: unverifiedProviderId,
      abn: "11 111 111 111",
    },
  ]);

  const orderRows = receiptOrderKinds.map((kind) => ({
    id: `NBY-RECEIPT-${kind.toUpperCase()}-${runId.slice(0, 8)}`,
    paymentId: `PAY-RECEIPT-${kind.toUpperCase()}-${runId.slice(0, 8)}`,
    kind,
    customerId,
    providerId:
      kind === "food"
        ? receiptProviderWithAbn
        : kind === "pharmacy"
          ? unverifiedProviderId
        : `receipt-provider-${kind}-${runId}`,
    providerName: `Receipt ${kind} supplier`,
    items: {
      items: [{ id: `receipt-item-${kind}`, name: `${kind} service`, quantity: 1, price: 10 }],
      metadata: {
        deliveryAddress: "PRIVATE DELIVERY ADDRESS",
        pickupAddress: "PRIVATE PICKUP ADDRESS",
        description: "PRIVATE CUSTOMER NOTE",
      },
    },
    address: "PRIVATE DELIVERY ADDRESS",
    subtotal: "10.00",
    deliveryFee: "2.50",
    total: "12.50",
    commission: "0.75",
    providerEarnings: "9.25",
    driverEarnings: "2.00",
    status: "completed",
    paymentStatus: "paid",
  }));
  await db.insert(marketplaceOrders).values(orderRows);
  const orderAttempts = orderRows.map((row) => ({
    id: row.paymentId,
    resourceType: "order",
    resourceId: row.id,
    customerId,
    amountCents: 1500,
    currency: row === orderRows[0] ? " usd " : "aud",
    idempotencyKey: `${row.paymentId}-idempotency`,
    status: "paid",
    authorizationStatus: "authorized",
    captureStatus: "captured",
    settlementStatus: "settled",
  }));
  await db.insert(marketplacePaymentAttempts).values(orderAttempts);
  createdPaymentAttemptIds.push(...orderAttempts.map((attempt) => attempt.id));
  const receiptOrderIds = orderRows.map((row) => row.id);
  createdOrderIds.push(...receiptOrderIds);

  const [rideRow] = await db.insert(marketplaceRides).values({
    id: `RIDE-RECEIPT-${runId.slice(0, 8)}`,
    paymentId: `PAY-RECEIPT-RIDE-${runId.slice(0, 8)}`,
    customerId,
    pickup: "PRIVATE RIDE PICKUP",
    destination: "PRIVATE RIDE DESTINATION",
    distance: "4.20",
    duration: "15 mins",
    fare: "21.00",
    commission: "1.26",
    driverEarnings: "19.74",
    status: "completed",
    driverId: null,
    driver: { id: receiptDriverId, name: "Receipt Driver", firstName: "Receipt" },
    paymentStatus: "paid",
  }).returning();
  assert.ok(rideRow);
  createdRideIds.push(rideRow.id);
  await db.insert(marketplacePaymentAttempts).values({
    id: rideRow.paymentId!,
    resourceType: "ride",
    resourceId: rideRow.id,
    customerId,
    amountCents: 2400,
    currency: "aud",
    idempotencyKey: `${rideRow.paymentId}-idempotency`,
    status: "paid",
    authorizationStatus: "authorized",
    captureStatus: "captured",
    settlementStatus: "settled",
  });
  createdPaymentAttemptIds.push(rideRow.paymentId!);

  for (const [index, orderId] of receiptOrderIds.entries()) {
    const response = await fetch(`${baseUrl}/api/orders/${orderId}/receipt`, {
      headers: customerAuth.headers,
    });
    assert.equal(response.status, 200);
    const receipt = await response.json();
    assert.equal(receipt.documentType, "Customer receipt");
    assert.deepEqual(receipt.intermediary, {
      name: "NABYA PTY LTD",
      role: "Marketplace Intermediary",
      abn: "21 702 890 784",
      email: "nabyaaustralia@gmail.com",
    });
    assert.equal(receipt.transaction.reference, orderId);
    assert.equal(receipt.transaction.service, receiptOrderKinds[index]);
    assert.equal(receipt.pricing.subtotal, 10);
    assert.equal(receipt.pricing.deliveryFee, 2.5);
    assert.equal(receipt.pricing.currency, index === 0 ? "USD" : "AUD");
    assert.equal(receipt.pricing.serviceTotal, 12.5);
    assert.equal(receipt.pricing.customerFee, 2.5);
    assert.equal(receipt.pricing.originalTotalPaid, 15);
    assert.equal(receipt.pricing.total, 15);
    assert.equal(receipt.payment.status, "paid");
    assert.equal("abn" in receipt.suppliedBy, false);
    const serialized = JSON.stringify(receipt);
    for (const sensitive of [
      "PRIVATE DELIVERY ADDRESS",
      "PRIVATE PICKUP ADDRESS",
      "PRIVATE CUSTOMER NOTE",
      "commission",
      "providerEarnings",
      "driverEarnings",
    ]) {
      assert.equal(serialized.includes(sensitive), false, sensitive);
    }
  }

  await db
    .update(marketplacePaymentAttempts)
    .set({ customerId: `${customerId}-wrong-customer` })
    .where(eq(marketplacePaymentAttempts.id, orderRows[0].paymentId));
  const wrongCustomerOrderAttempt = await fetch(
    `${baseUrl}/api/orders/${receiptOrderIds[0]}/receipt`,
    { headers: customerAuth.headers },
  );
  const wrongCustomerOrderBody = await wrongCustomerOrderAttempt.json();
  assert.equal(wrongCustomerOrderAttempt.status, 409);
  assert.equal(JSON.stringify(wrongCustomerOrderBody).includes("15"), false);
  await db
    .update(marketplacePaymentAttempts)
    .set({ customerId })
    .where(eq(marketplacePaymentAttempts.id, orderRows[0].paymentId));

  for (const paymentStatus of [
    "paid",
    "partially_refunded",
    "refunded",
    "disputed",
  ]) {
    await db
      .update(marketplacePaymentAttempts)
      .set({ status: paymentStatus })
      .where(eq(marketplacePaymentAttempts.id, orderRows[0].paymentId));
    const response = await fetch(
      `${baseUrl}/api/orders/${receiptOrderIds[0]}/receipt`,
      { headers: customerAuth.headers },
    );
    assert.equal(response.status, 200);
  }
  for (const paymentStatus of ["not_started", "processing", "failed"]) {
    await db
      .update(marketplacePaymentAttempts)
      .set({ status: paymentStatus })
      .where(eq(marketplacePaymentAttempts.id, orderRows[0].paymentId));
    const response = await fetch(
      `${baseUrl}/api/orders/${receiptOrderIds[0]}/receipt`,
      { headers: customerAuth.headers },
    );
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /linked successful payment attempt/i);
  }
  await db
    .update(marketplacePaymentAttempts)
    .set({ status: "paid" })
    .where(eq(marketplacePaymentAttempts.id, orderRows[0].paymentId));
  await db
    .update(marketplaceOrders)
    .set({ paymentId: null })
    .where(eq(marketplaceOrders.id, receiptOrderIds[0]));
  const missingAttemptReceipt = await fetch(
    `${baseUrl}/api/orders/${receiptOrderIds[0]}/receipt`,
    { headers: customerAuth.headers },
  );
  assert.equal(missingAttemptReceipt.status, 409);
  await db
    .update(marketplaceOrders)
    .set({ paymentId: orderRows[0].paymentId })
    .where(eq(marketplaceOrders.id, receiptOrderIds[0]));
  await db.insert(marketplaceRefunds).values({
    id: `REFUND-RECEIPT-${runId.slice(0, 8)}`,
    paymentId: orderRows[0].paymentId,
    resourceType: "order",
    resourceId: receiptOrderIds[0],
    amountCents: 400,
    reason: "receipt_regression",
    idempotencyKey: `REFUND-RECEIPT-IDEMPOTENCY-${runId}`,
    status: "succeeded",
  });
  await db
    .update(marketplacePaymentAttempts)
    .set({ status: "partially_refunded" })
    .where(eq(marketplacePaymentAttempts.id, orderRows[0].paymentId));
  const refundedReceiptResponse = await fetch(
    `${baseUrl}/api/orders/${receiptOrderIds[0]}/receipt`,
    { headers: customerAuth.headers },
  );
  const refundedReceipt = await refundedReceiptResponse.json();
  assert.equal(refundedReceiptResponse.status, 200);
  assert.equal(refundedReceipt.pricing.originalTotalPaid, 15);
  assert.equal(refundedReceipt.pricing.refundedAmount, 4);
  assert.equal(refundedReceipt.pricing.netPaid, 11);
  const disputeId = `DISPUTE-RECEIPT-${runId.slice(0, 8)}`;
  await db.insert(marketplacePaymentDisputes).values({
    id: disputeId,
    paymentId: orderRows[0].paymentId,
    resourceType: "order",
    resourceId: receiptOrderIds[0],
    status: "open",
    reason: "receipt_regression",
    amountCents: 500,
  });
  await db
    .update(marketplacePaymentAttempts)
    .set({ status: "disputed" })
    .where(eq(marketplacePaymentAttempts.id, orderRows[0].paymentId));
  const disputedReceiptResponse = await fetch(
    `${baseUrl}/api/orders/${receiptOrderIds[0]}/receipt`,
    { headers: customerAuth.headers },
  );
  const disputedReceipt = await disputedReceiptResponse.json();
  assert.equal(disputedReceiptResponse.status, 200);
  assert.equal(disputedReceipt.payment.status, "disputed");
  assert.equal(disputedReceipt.payment.disputedAmount, 5);
  assert.equal(disputedReceipt.payment.disputeStatus, "open");

  await db
    .update(marketplacePaymentAttempts)
    .set({ status: "processing" })
    .where(eq(marketplacePaymentAttempts.id, rideRow.paymentId!));
  const unpaidRideReceipt = await fetch(
    `${baseUrl}/api/rides/${rideRow.id}/receipt`,
    { headers: customerAuth.headers },
  );
  assert.equal(unpaidRideReceipt.status, 409);
  assert.match((await unpaidRideReceipt.json()).error, /linked successful payment attempt/i);
  await db
    .update(marketplacePaymentAttempts)
    .set({ status: "paid" })
    .where(eq(marketplacePaymentAttempts.id, rideRow.paymentId!));

  const rideReceiptResponse = await fetch(
    `${baseUrl}/api/rides/${rideRow.id}/receipt`,
    { headers: customerAuth.headers },
  );
  assert.equal(rideReceiptResponse.status, 200);
  const rideReceipt = await rideReceiptResponse.json();
  assert.equal(rideReceipt.suppliedBy.name, "Receipt Driver");
  assert.equal("abn" in rideReceipt.suppliedBy, false);
  assert.equal(rideReceipt.pricing.currency, "AUD");
  assert.equal(rideReceipt.pricing.fare, 21);
  assert.equal(rideReceipt.pricing.serviceTotal, 21);
  assert.equal(rideReceipt.pricing.customerFee, 3);
  assert.equal(rideReceipt.pricing.originalTotalPaid, 24);
  assert.equal(rideReceipt.pricing.total, 24);
  assert.equal(JSON.stringify(rideReceipt).includes("PRIVATE RIDE PICKUP"), false);
  assert.equal(JSON.stringify(rideReceipt).includes("PRIVATE RIDE DESTINATION"), false);
  assert.equal(JSON.stringify(rideReceipt).includes("commission"), false);
  assert.equal(JSON.stringify(rideReceipt).includes("driverEarnings"), false);

  await db
    .update(marketplacePaymentAttempts)
    .set({ customerId: `${customerId}-wrong-customer` })
    .where(eq(marketplacePaymentAttempts.id, rideRow.paymentId!));
  const wrongCustomerRideAttempt = await fetch(
    `${baseUrl}/api/rides/${rideRow.id}/receipt`,
    { headers: customerAuth.headers },
  );
  const wrongCustomerRideBody = await wrongCustomerRideAttempt.json();
  assert.equal(wrongCustomerRideAttempt.status, 409);
  assert.equal(JSON.stringify(wrongCustomerRideBody).includes("24"), false);
  await db
    .update(marketplacePaymentAttempts)
    .set({ customerId })
    .where(eq(marketplacePaymentAttempts.id, rideRow.paymentId!));

  const missingOrderId = receiptOrderIds[1];
  const otherOwner = await fetch(`${baseUrl}/api/orders/${missingOrderId}/receipt`, {
    headers: otherCustomerAuth.headers,
  });
  assert.equal(otherOwner.status, 404);
  const providerRole = await fetch(`${baseUrl}/api/orders/${missingOrderId}/receipt`, {
    headers: testAuth("receipt-operational-provider", "provider").headers,
  });
  assert.equal(providerRole.status, 403);
  const unauthenticated = await fetch(`${baseUrl}/api/rides/${rideRow.id}/receipt`);
  assert.equal(unauthenticated.status, 401);
});

test(
  "keeps customer ride history complete and separate from the courier queue",
  async () => {
    type RideView = {
      id: string;
      pickup?: string;
      destination?: string;
      distance: number;
      duration: string;
      fare: number;
      status: string;
      driver: { id: string; firstName: string } | null;
      driverEarnings?: number;
    };
    const expected = {
      pickup: "Central Station",
      destination: "Bondi Beach",
      distance: 6.2,
      duration: "18 mins",
      fare: 24.5,
    };
    const multiRoleRide = await request<RideView>("/api/rides", {
      ...json(expected),
      ...testAuth("driver-owner-a", "customer"),
    });
    const customerOnlyRide = await request<RideView>("/api/rides", {
      ...json({
        pickup: "Town Hall",
        destination: "Manly",
        distance: 14.1,
        duration: "31 mins",
        fare: 42,
      }),
      ...testAuth("ride-history-customer"),
    });
    createdRideIds.push(multiRoleRide.id, customerOnlyRide.id);
    await activateTestPayment("ride", multiRoleRide.id, "driver-owner-a", "ride-history-multi");
    await activateTestPayment("ride", customerOnlyRide.id, "ride-history-customer", "ride-history-own");

    assert.deepEqual(
      {
        pickup: multiRoleRide.pickup,
        destination: multiRoleRide.destination,
        distance: multiRoleRide.distance,
        duration: multiRoleRide.duration,
        fare: multiRoleRide.fare,
        status: "Searching for Driver",
        driver: multiRoleRide.driver,
      },
      {
        ...expected,
        status: "Searching for Driver",
        driver: null,
      },
    );

    for (const path of ["/api/rides", "/api/rides?scope=customer"]) {
      const history = await request<RideView[]>(
        path,
        testAuth("driver-owner-a", "customer"),
      );
      const ownRide = history.find(({ id }) => id === multiRoleRide.id);
      assert.ok(ownRide, `${path} omitted the multi-role customer's ride`);
      assert.equal(
        history.some(({ id }) => id === customerOnlyRide.id),
        false,
        `${path} leaked another customer's ride`,
      );
      assert.equal(ownRide.pickup, expected.pickup);
      assert.equal(ownRide.destination, expected.destination);
      assert.equal(ownRide.fare, expected.fare);
      assert.equal(ownRide.distance, expected.distance);
      assert.equal(ownRide.duration, expected.duration);
      assert.equal(ownRide.status, "Searching for Driver");
      assert.equal(ownRide.driver, null);
      assert.equal("driverEarnings" in ownRide, false);
    }

    const customerOnlyHistory = await request<RideView[]>(
      "/api/rides?scope=customer",
      testAuth("ride-history-customer"),
    );
    assert.equal(
      customerOnlyHistory.some(({ id }) => id === customerOnlyRide.id),
      true,
    );
    assert.equal(
      customerOnlyHistory.some(({ id }) => id === multiRoleRide.id),
      false,
    );

    const courierQueue = await request<RideView[]>(
      "/api/rides?scope=driver",
      testAuth("driver-owner-a", "customer"),
    );
    const queueOffer = courierQueue.find(({ id }) => id === multiRoleRide.id);
    assert.ok(queueOffer);
    assert.equal("pickup" in queueOffer, false);
    assert.equal("destination" in queueOffer, false);
    assert.equal(typeof queueOffer.driverEarnings, "number");

    const courierOnlyQueue = await request<RideView[]>(
      "/api/rides",
      testAuth("driver-owner-a", "driver"),
    );
    assert.equal(
      courierOnlyQueue.some(({ id }) => id === multiRoleRide.id),
      true,
    );
    const courierCustomerScope = await fetch(
      `${baseUrl}/api/rides?scope=customer`,
      testAuth("driver-owner-a", "driver"),
    );
    assert.equal(courierCustomerScope.status, 403);
    const customerDriverScope = await fetch(
      `${baseUrl}/api/rides?scope=driver`,
      testAuth("ride-history-customer"),
    );
    assert.equal(customerDriverScope.status, 403);

    const signedOutHistory = await fetch(
      `${baseUrl}/api/rides?scope=customer`,
    );
    assert.equal(signedOutHistory.status, 401);
    const signedOutCreate = await fetch(`${baseUrl}/api/rides`, json(expected));
    assert.equal(signedOutCreate.status, 401);

    let lifecycle = await request<RideView>(
      `/api/requests/${multiRoleRide.id}/decision`,
      {
        ...patchJson({ decision: "accept" }),
        ...testAuth("lifecycle-driver", "driver"),
      },
    );
    assert.equal(lifecycle.status, "Driver Assigned");
    assert.ok(lifecycle.driver);
    assert.equal(lifecycle.pickup, expected.pickup);
    assert.equal(lifecycle.destination, expected.destination);
    assert.equal(lifecycle.fare, expected.fare);
    assert.equal(lifecycle.distance, expected.distance);
    assert.equal(lifecycle.duration, expected.duration);

    for (const status of ["Trip Started", "Trip Completed"]) {
      lifecycle = await request<RideView>(
        `/api/rides/${multiRoleRide.id}/status`,
        {
          ...patchJson({ status }),
          ...testAuth("lifecycle-driver", "driver"),
        },
      );
      assert.equal(lifecycle.status, status.toLowerCase());
      assert.equal(lifecycle.pickup, expected.pickup);
      assert.equal(lifecycle.destination, expected.destination);
      assert.equal(lifecycle.fare, expected.fare);
      assert.equal(lifecycle.distance, expected.distance);
      assert.equal(lifecycle.duration, expected.duration);
      assert.equal(lifecycle.driver?.id, lifecycleDriverId);
    }

    const completedHistory = await request<RideView[]>(
      "/api/rides?scope=customer",
      testAuth("driver-owner-a", "customer"),
    );
    const completedRide = completedHistory.find(
      ({ id }) => id === multiRoleRide.id,
    );
    assert.ok(completedRide);
    assert.equal(completedRide.pickup, expected.pickup);
    assert.equal(completedRide.destination, expected.destination);
    assert.equal(completedRide.fare, expected.fare);
    assert.equal(completedRide.distance, expected.distance);
    assert.equal(completedRide.duration, expected.duration);
    // Ride statuses are stored in canonical lower-case (B16), whatever casing the client sent.
    assert.equal(completedRide.status, "trip completed");
    assert.equal(completedRide.driver?.id, lifecycleDriverId);
    assert.equal("driverEarnings" in completedRide, false);
  },
  { timeout: 60_000 },
);

test(
  "isolates non-production provider fixtures and verifies their provider handoffs",
  async () => {
    const legitimateProviderId = await provisionProviderFixture(
      "production-onboarding-owner",
    );
    const legitimateDriverId = await provisionDriverFixture(
      "production-onboarding-driver",
      ["parcel", "rides"],
    );
    const testProviderIds = [
      "rest-harbour",
      "rest-spice",
      "rest-pasta",
      "pharm-green",
      "pharm-city",
      "parcel-local",
      "grocery-market",
      "grocery-green",
      "laundry-fresh",
      "laundry-press",
      "trades-spark",
      "trades-home",
      "shopping-boutique",
      "shopping-tech",
      "test-provider-pharmacy",
      "test-provider-grocery",
      "test-provider-laundry",
      "test-provider-shopping",
    ];
    const [claimedHistoricalProviders, claimedHistoricalDrivers] =
      await Promise.all([
        db.select({ providerId: marketplaceProviderAccounts.providerId })
          .from(marketplaceProviderAccounts),
        db.select({
          driverId: marketplaceDriverAccounts.driverId,
          clerkUserId: marketplaceDriverAccounts.clerkUserId,
        })
          .from(marketplaceDriverAccounts),
      ]);
    const claimedHistoricalProviderIds = new Set(
      claimedHistoricalProviders.map(({ providerId }) => providerId),
    );
    const claimedHistoricalDriverIds = new Set(
      claimedHistoricalDrivers.map(({ driverId }) => driverId),
    );
    const historicalProvider = historicalProviderProfiles.find(
      ({ providerId }) => !claimedHistoricalProviderIds.has(providerId),
    );
    const unclaimedHistoricalDriver = historicalDriverProfiles.find(
      ({ driverId }) => !claimedHistoricalDriverIds.has(driverId),
    );
    const historicalDriver =
      unclaimedHistoricalDriver ??
      historicalDriverProfiles.find(({ driverId }) =>
        claimedHistoricalDriverIds.has(driverId));
    assert.ok(historicalProvider);
    assert.ok(historicalDriver);

    const historicalProviderOwner = testUserId(
      "production-historical-provider-owner",
    );
    const historicalDriverOwner =
      claimedHistoricalDrivers.find(
        ({ driverId }) => driverId === historicalDriver.driverId,
      )?.clerkUserId ??
      testUserId("production-historical-driver-owner");
    const historicalDriverAuth: RequestInit = {
      headers: {
        "x-test-user-id": historicalDriverOwner,
        "x-test-role": "customer",
      },
    };
    await db.insert(marketplaceProviderProfiles).values({
      ...historicalProvider,
      serviceArea: "Sydney",
      contactEmail: `${historicalProvider.providerId}@historical.nabya.invalid`,
      contactPhone: "Not recorded",
      isOpen: false,
      offerings: [],
      pharmacyComplianceAcknowledged: false,
      professionalCategory: null,
      status: "pending_review",
    }).onConflictDoNothing();
    await db.insert(marketplaceProviderAccounts).values({
      clerkUserId: historicalProviderOwner,
      providerId: historicalProvider.providerId,
      status: "active",
    });
    await db.insert(marketplaceDriverProfiles).values({
      ...historicalDriver,
      serviceArea: "Sydney",
      contactEmail: `${historicalDriver.driverId}@historical.nabya.invalid`,
      contactPhone: "Not recorded",
      available: false,
      transportRequirementsAcknowledged: false,
      status: "pending_review",
    }).onConflictDoNothing();
    if (unclaimedHistoricalDriver) {
      await db.insert(marketplaceDriverAccounts).values({
        clerkUserId: historicalDriverOwner,
        driverId: historicalDriver.driverId,
        status: "active",
      });
    }

    const originalProductionIsolation =
      process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION;
    process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION = "true";
    try {
      assert.equal(canUseSeededProviderProfiles(), false);
      assert.equal(
        isProductionVisibleOrder({
          id: "NBY-DEMO01",
          customerId: "legacy",
          providerId: "rest-harbour",
        } as typeof marketplaceOrders.$inferSelect),
        false,
      );
      assert.equal(
        isProductionVisibleOrder({
          id: "NBY-REAL01",
          customerId: "user_real",
          providerId: "approved-provider",
        } as typeof marketplaceOrders.$inferSelect),
        true,
      );
      assert.equal(
        isProductionVisibleRide({
          id: "RIDE-DEMO01",
          customerId: "legacy",
        } as typeof marketplaceRides.$inferSelect),
        false,
      );
      assert.equal(
        isProductionVisibleRide({
          id: "RIDE-REAL01",
          customerId: "user_real",
          driver: { id: "driver-maya" },
        } as typeof marketplaceRides.$inferSelect),
        false,
      );
      assert.equal(
        isProductionVisibleRide({
          id: "RIDE-REAL02",
          customerId: "user_real",
          driver: { id: "approved-driver" },
        } as typeof marketplaceRides.$inferSelect),
        true,
      );

      const historicalProviderAccount = await request<{
        provider: { id: string } | null;
        availableProviders: Array<{ id: string }>;
      }>("/api/provider/account", testAuth(
        "production-historical-provider-owner",
        "admin",
      ));
      assert.equal(historicalProviderAccount.provider, null);
      assert.deepEqual(historicalProviderAccount.availableProviders, []);
      assert.equal(
        await request<Json | null>(
          "/api/provider/profile",
          testAuth("production-historical-provider-owner", "admin"),
        ),
        null,
      );

      const historicalDriverAccount = await request<{
        driver: { id: string } | null;
        profile: { driverId: string } | null;
        availableDrivers: Array<{ id: string }>;
      }>("/api/driver/account", historicalDriverAuth);
      assert.equal(historicalDriverAccount.driver, null);
      assert.equal(historicalDriverAccount.profile, null);
      assert.deepEqual(historicalDriverAccount.availableDrivers, []);
      assert.equal(
        await request<Json | null>(
          "/api/driver/profile",
          historicalDriverAuth,
        ),
        null,
      );

      const legitimateProviderAccount = await request<{
        provider: { id: string } | null;
      }>("/api/provider/account", testAuth("production-onboarding-owner"));
      assert.equal(legitimateProviderAccount.provider?.id, legitimateProviderId);
      const legitimateProviderProfile = await request<{ providerId: string }>(
        "/api/provider/profile",
        testAuth("production-onboarding-owner"),
      );
      assert.equal(legitimateProviderProfile.providerId, legitimateProviderId);

      const legitimateDriverAccount = await request<{
        driver: { id: string } | null;
        profile: { driverId: string } | null;
      }>("/api/driver/account", testAuth(
        "production-onboarding-driver",
        "driver",
      ));
      assert.equal(legitimateDriverAccount.driver?.id, legitimateDriverId);
      assert.equal(legitimateDriverAccount.profile?.driverId, legitimateDriverId);

      const seededProviderAttachment = await fetch(
        `${baseUrl}/api/provider/account`,
        {
          ...json({ providerId: historicalProvider.providerId }),
          headers: {
            "content-type": "application/json",
            ...testAuth("production-seeded-provider-claim").headers,
          },
        },
      );
      assert.equal(seededProviderAttachment.status, 403);
      const seededDriverAttachment = await fetch(
        `${baseUrl}/api/driver/account`,
        {
          ...json({ driverId: historicalDriver.driverId }),
          headers: {
            "content-type": "application/json",
            ...testAuth("production-seeded-driver-claim").headers,
          },
        },
      );
      assert.equal(seededDriverAttachment.status, 403);
    } finally {
      if (originalProductionIsolation === undefined) {
        delete process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION;
      } else {
        process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION =
          originalProductionIsolation;
      }
    }
    assert.equal(canUseSeededProviderProfiles(), true);

    const bootstrap = await request<{
      pharmacies: Array<{
        id: string;
        name: string;
        deliveryFee: number;
      }>;
      products: Array<{
        id: string;
        pharmacyId: string;
        name: string;
        price: number;
      }>;
      marketplaceProviders: Array<{
        id: string;
        name: string;
        kind: string;
        deliveryFee: number;
      }>;
      marketplaceItems: Array<{
        id: string;
        providerId: string;
        kind: string;
        name: string;
        price: number;
      }>;
    }>("/api/bootstrap");
    const developmentIds = new Set([
      ...bootstrap.pharmacies.map(({ id }) => id),
      ...bootstrap.marketplaceProviders.map(({ id }) => id),
    ]);
    for (const providerId of testProviderIds.slice(-4)) {
      assert.equal(developmentIds.has(providerId), true);
    }
    const owners = {
      pharmacy: "test-provider-owner-pharmacy",
      grocery: "test-provider-owner-grocery",
      laundry: "test-provider-owner-laundry",
      shopping: "test-provider-owner-shopping",
    } as const;
    const ownedProviderIds = Object.fromEntries(
      await Promise.all(
        (Object.keys(owners) as Array<keyof typeof owners>).map(async (kind) => [
          kind,
          await provisionProviderFixture(
            owners[kind],
            kind,
            kind === "pharmacy" ? "Test OTC" : "Test",
          ),
        ]),
      ),
    ) as Record<keyof typeof owners, string>;
    const isolatedBootstrap = await request<{
      pharmacies: Array<{ id: string; name: string; deliveryFee: number }>;
      products: Array<{ id: string; pharmacyId: string; name: string; price: number }>;
      marketplaceProviders: Array<{
        id: string;
        name: string;
        deliveryFee: number;
      }>;
      marketplaceItems: Array<{
        id: string;
        providerId: string;
        name: string;
        price: number;
      }>;
    }>("/api/bootstrap");
    const providers = {
      pharmacy: isolatedBootstrap.pharmacies.find(
        ({ id }) => id === ownedProviderIds.pharmacy,
      )!,
      ...Object.fromEntries(
        ["grocery", "laundry", "shopping"].map((kind) => [
          kind,
          isolatedBootstrap.marketplaceProviders.find(
            ({ id }) => id === ownedProviderIds[kind as keyof typeof owners],
          )!,
        ]),
      ),
    } as Record<
      keyof typeof owners,
      { id: string; name: string; deliveryFee: number }
    >;
    const items = {
      pharmacy: isolatedBootstrap.products.find(
        ({ pharmacyId }) => pharmacyId === ownedProviderIds.pharmacy,
      )!,
      ...Object.fromEntries(
        ["grocery", "laundry", "shopping"].map((kind) => [
          kind,
          isolatedBootstrap.marketplaceItems.find(
            ({ providerId }) => providerId === ownedProviderIds[kind as keyof typeof owners],
          )!,
        ]),
      ),
    } as Record<
      keyof typeof owners,
      { id: string; name: string; price: number }
    >;
    for (const kind of Object.keys(owners) as Array<keyof typeof owners>) {
      assert.ok(providers[kind], `missing ${kind} test provider`);
      assert.ok(items[kind], `missing ${kind} test item`);
      const account = await request<{ provider: { id: string; kind: string } | null }>(
        "/api/provider/account",
        testAuth(owners[kind], "provider"),
      );
      assert.equal(account.provider?.id, providers[kind].id);
      assert.equal(account.provider?.kind, kind);
    }

    const created = new Map<
      keyof typeof owners,
      { id: string; status: string }
    >();
    for (const kind of Object.keys(owners) as Array<keyof typeof owners>) {
      const provider = providers[kind];
      const item = items[kind];
      const order = await request<{ id: string; status: string }>("/api/orders", {
        ...json({
          kind,
          providerId: provider.id,
          providerName: provider.name,
          items: [{
            id: item.id,
            name: item.name,
            price: item.price,
            quantity: 1,
          }],
          address: `TEST ONLY ${kind} delivery`,
          deliveryFee: provider.deliveryFee,
          ...(kind === "laundry"
            ? { pickupAddress: "TEST ONLY laundry pickup" }
            : {}),
        }),
        ...testAuth("test-provider-customer"),
      });
      createdOrderIds.push(order.id);
      await activateTestPayment("order", order.id, "test-provider-customer", `isolated-${kind}`);
      created.set(kind, order);
    }
    const testOrderIds = new Set([...created.values()].map(({ id }) => id));

    for (const kind of Object.keys(owners) as Array<keyof typeof owners>) {
      const dashboard = await request<Array<{ id: string; kind: string }>>(
        `/api/orders?scope=provider&kind=${kind}`,
        testAuth(owners[kind], "provider"),
      );
      const fixtureOrders = dashboard.filter(({ id }) => testOrderIds.has(id));
      assert.deepEqual(
        fixtureOrders.map(({ id }) => id),
        [created.get(kind)!.id],
        `${kind} provider dashboard was not ownership-isolated`,
      );
    }

    const wrongProviderDecision = await fetch(
      `${baseUrl}/api/requests/${created.get("grocery")!.id}/decision`,
      {
        ...patchJson({ decision: "accept" }),
        headers: {
          "content-type": "application/json",
          ...testAuth(owners.shopping, "provider").headers,
        },
      },
    );
    assert.equal(wrongProviderDecision.status, 404);

    const courierBeforeReady = await request<Array<{ id: string }>>(
      "/api/orders?scope=driver",
      testAuth("driver-owner-b", "driver"),
    );
    for (const { id } of created.values()) {
      assert.equal(courierBeforeReady.some((order) => order.id === id), false);
    }

    const pharmacy = created.get("pharmacy")!;
    const prematurePharmacyApproval = await fetch(
      `${baseUrl}/api/requests/${pharmacy.id}/decision`,
      {
        ...patchJson({ decision: "accept" }),
        headers: {
          "content-type": "application/json",
          ...testAuth(owners.pharmacy, "provider").headers,
        },
      },
    );
    assert.equal(prematurePharmacyApproval.status, 409);
    await request(`/api/requests/${pharmacy.id}/decision`, {
      ...patchJson({ decision: "review" }),
      ...testAuth(owners.pharmacy, "provider"),
    });
    await request(`/api/requests/${pharmacy.id}/decision`, {
      ...patchJson({ decision: "accept" }),
      ...testAuth(owners.pharmacy, "provider"),
    });
    for (const status of ["preparing", "ready"]) {
      await request(`/api/orders/${pharmacy.id}/status`, {
        ...patchJson({ status }),
        ...testAuth(owners.pharmacy, "provider"),
      });
    }

    for (const kind of ["grocery", "shopping"] as const) {
      const order = created.get(kind)!;
      await request(`/api/requests/${order.id}/decision`, {
        ...patchJson({ decision: "accept" }),
        ...testAuth(owners[kind], "provider"),
      });
      for (const status of ["preparing", "ready"]) {
        await request(`/api/orders/${order.id}/status`, {
          ...patchJson({ status }),
          ...testAuth(owners[kind], "provider"),
        });
      }
    }

    const laundry = created.get("laundry")!;
    await request(`/api/requests/${laundry.id}/decision`, {
      ...patchJson({ decision: "accept" }),
      ...testAuth(owners.laundry, "provider"),
    });
    await request(`/api/orders/${laundry.id}/status`, {
      ...patchJson({ status: "pickup_ready" }),
      ...testAuth(owners.laundry, "provider"),
    });

    const courierReady = await request<Array<{ id: string; status: string }>>(
      "/api/orders?scope=driver",
      testAuth("driver-owner-b", "driver"),
    );
    for (const kind of Object.keys(owners) as Array<keyof typeof owners>) {
      const offer = courierReady.find(({ id }) => id === created.get(kind)!.id);
      assert.ok(offer, `${kind} did not hand off to the courier queue`);
      assert.equal(
        offer.status,
        kind === "laundry" ? "pickup_ready" : "ready",
      );
    }

    await request(`/api/requests/${laundry.id}/decision`, {
      ...patchJson({ decision: "accept" }),
      ...testAuth("driver-owner-b", "driver"),
    });
    for (const status of ["picked_up", "at_provider"]) {
      await request(`/api/orders/${laundry.id}/status`, {
        ...patchJson({ status }),
        ...testAuth("driver-owner-b", "driver"),
      });
    }
    const laundryAtProvider = await request<Array<{ id: string; status: string }>>(
      "/api/orders?scope=provider&kind=laundry",
      testAuth(owners.laundry, "provider"),
    );
    assert.equal(
      laundryAtProvider.find(({ id }) => id === laundry.id)?.status,
      "at_provider",
    );
    for (const status of ["preparing", "ready"]) {
      await request(`/api/orders/${laundry.id}/status`, {
        ...patchJson({ status }),
        ...testAuth(owners.laundry, "provider"),
      });
    }
    for (const status of ["return_picked_up", "returning", "delivered"]) {
      await request(`/api/orders/${laundry.id}/status`, {
        ...patchJson({ status }),
        ...testAuth("driver-owner-b", "driver"),
      });
    }

    const otherCustomer = await request<Array<{ id: string }>>(
      "/api/orders?scope=customer",
      testAuth("test-provider-other-customer"),
    );
    for (const { id } of created.values()) {
      assert.equal(otherCustomer.some((order) => order.id === id), false);
    }
  },
  { timeout: 60_000 },
);

test(
  "creates and manages a provider-owned onboarding profile with compliance guards",
  async () => {
    const profileInput = {
      name: "Harbour Test Services",
      kind: "grocery",
      serviceArea: "Sydney CBD",
      contactEmail: "owner@example.com",
      contactPhone: "0400000000",
      isOpen: true,
      services: ["Local grocery delivery", "Pantry packs"],
      offerings: [{
        name: "Launch pantry pack",
        description: "A test launch offering.",
        category: "Pantry",
        price: 18,
      }],
    };

    const signedOut = await fetch(`${baseUrl}/api/provider/profile`);
    assert.equal(signedOut.status, 401);

    const unlinkedAccount = await request<{
      provider: { id: string } | null;
    }>("/api/provider/account", testAuth("onboarding-owner"));
    assert.equal(unlinkedAccount.provider, null);
    const unlinkedProfile = await fetch(`${baseUrl}/api/provider/profile`, {
      headers: testAuth("onboarding-owner").headers,
    });
    assert.equal(unlinkedProfile.status, 200);
    assert.equal(await unlinkedProfile.json(), null);

    const created = await request<{
      providerId: string;
      name: string;
      kind: string;
      status: string;
      pharmacyComplianceRequired: boolean;
      offerings: Array<{ price: number }>;
    }>("/api/provider/profile", {
      ...json(profileInput),
      ...testAuth("onboarding-owner"),
    });
    assert.match(created.providerId, /^provider-/);
    assert.equal(created.name, profileInput.name);
    assert.equal(created.kind, "grocery");
    assert.equal(created.status, "pending_review");
    assert.equal(created.pharmacyComplianceRequired, false);
    assert.equal(created.offerings[0]?.price, 18);

    const account = await request<{
      provider: { id: string; name: string; kind: string } | null;
    }>("/api/provider/account", testAuth("onboarding-owner"));
    assert.equal(account.provider, null);

    const loaded = await request<{ providerId: string; contactPhone: string }>(
      "/api/provider/profile",
      testAuth("onboarding-owner"),
    );
    assert.equal(loaded.providerId, created.providerId);
    assert.equal(loaded.contactPhone, profileInput.contactPhone);

    const updated = await request<{ name: string; status: string }>(
      "/api/provider/profile",
      {
        ...patchJson({
          ...profileInput,
          name: "Harbour Test Services Updated",
          contactPhone: "0400000001",
        }),
        ...testAuth("onboarding-owner"),
      },
    );
    assert.equal(updated.name, "Harbour Test Services Updated");
    assert.equal(updated.status, "pending_review");

    const immutableCategory = await fetch(`${baseUrl}/api/provider/profile`, {
      ...patchJson({ ...profileInput, kind: "shopping" }),
      headers: {
        "content-type": "application/json",
        ...testAuth("onboarding-owner").headers,
      },
    });
    assert.equal(immutableCategory.status, 409);

    const marketplace = await request<{
      marketplaceProviders: Array<{ id: string }>;
    }>("/api/bootstrap");
    assert.equal(
      marketplace.marketplaceProviders.some(({ id }) => id === created.providerId),
      false,
    );
    assert.equal(
      marketplace.marketplaceItems?.some(
        ({ providerId }) => providerId === created.providerId,
      ),
      false,
    );

    const nonAdminPending = await fetch(
      `${baseUrl}/api/admin/provider-profiles`,
      { headers: testAuth("onboarding-owner").headers },
    );
    assert.equal(nonAdminPending.status, 404);
    const pendingProfiles = await request<
      Array<{
        providerId: string;
        contactEmail: string;
        contactPhone: string;
        status: string;
      }>
    >("/api/admin/provider-profiles", testAuth("approval-admin", "admin"));
    const pendingCreated = pendingProfiles.find(
      ({ providerId }) => providerId === created.providerId,
    );
    assert.ok(pendingCreated);
    assert.equal(pendingCreated.contactEmail, profileInput.contactEmail);
    assert.equal(pendingCreated.contactPhone, "0400000001");
    assert.equal(pendingCreated.status, "pending_review");

    await markAccountStripeReady("onboarding-owner", "provider");
    await moveLinkedLeadToUnderReview("onboarding-owner");
    const approved = await request<{ providerId: string; status: string }>(
      `/api/admin/provider-profiles/${created.providerId}/decision`,
      {
        ...patchJson(approvedProviderReview("grocery")),
        ...testAuth("approval-admin", "admin"),
      },
    );
    assert.equal(approved.providerId, created.providerId);
    assert.equal(approved.status, "active");

    const ownerAccountAfterApproval = await request<{
      provider: { id: string; name: string; kind: string } | null;
    }>("/api/provider/account", testAuth("onboarding-owner"));
    assert.deepEqual(ownerAccountAfterApproval.provider, {
      id: created.providerId,
      name: "Harbour Test Services Updated",
      kind: "grocery",
    });
    const ownerProfileAfterApproval = await request<{
      providerId: string;
      status: string;
    }>("/api/provider/profile", testAuth("onboarding-owner"));
    assert.equal(ownerProfileAfterApproval.providerId, created.providerId);
    assert.equal(ownerProfileAfterApproval.status, "active");
    // A fresh request models reloading the provider dashboard after the
    // approval happened in the admin session.
    const reloadedOwnerProfile = await request<{
      providerId: string;
      status: string;
    }>("/api/provider/profile", testAuth("onboarding-owner"));
    assert.equal(reloadedOwnerProfile.providerId, created.providerId);
    assert.equal(reloadedOwnerProfile.status, "active");

    const approvedMarketplace = await request<{
      marketplaceProviders: Array<{ id: string; name: string }>;
      marketplaceItems: Array<{ id: string; providerId: string; price: number }>;
    }>("/api/bootstrap");
    const approvedProvider = approvedMarketplace.marketplaceProviders.find(
      ({ id }) => id === created.providerId,
    );
    assert.equal(approvedProvider?.name, "Harbour Test Services Updated");
    const approvedItem = approvedMarketplace.marketplaceItems.find(
      ({ providerId }) => providerId === created.providerId,
    );
    assert.equal(approvedItem?.price, 18);

    const approvedOrder = await request<{
      id: string;
      providerId: string;
      total: number;
    }>(
      "/api/orders",
      {
        ...json({
          kind: "grocery",
          providerId: created.providerId,
          providerName: "Forged customer name",
          items: [{
            id: approvedItem?.id,
            name: "Forged item name",
            price: 0.01,
            quantity: 1,
          }],
          address: "Sydney CBD, NSW 2000",
          deliveryFee: 999,
        }),
        ...testAuth("approval-customer"),
      },
    );
    createdOrderIds.push(approvedOrder.id);
    assert.equal(approvedOrder.providerId, created.providerId);
    assert.equal(approvedOrder.total, 18);

    const rejectedProfile = await request<{ providerId: string; status: string }>(
      "/api/provider/profile",
      {
        ...json({ ...profileInput, name: "Rejected Test Business" }),
        ...testAuth("approval-rejected-owner"),
      },
    );
    assert.equal(rejectedProfile.status, "pending_review");
    await moveLinkedLeadToUnderReview("approval-rejected-owner");
    const rejected = await request<{ providerId: string; status: string }>(
      `/api/admin/provider-profiles/${rejectedProfile.providerId}/decision`,
      {
        ...patchJson({ decision: "reject", reason: "Rejected test provider application." }),
        ...testAuth("approval-admin", "admin"),
      },
    );
    assert.equal(rejected.status, "rejected");
    const afterRejection = await request<{
      marketplaceProviders: Array<{ id: string }>;
      marketplaceItems: Array<{ providerId: string }>;
    }>("/api/bootstrap");
    assert.equal(
      afterRejection.marketplaceProviders.some(
        ({ id }) => id === rejectedProfile.providerId,
      ),
      false,
    );
    assert.equal(
      afterRejection.marketplaceItems.some(
        ({ providerId }) => providerId === rejectedProfile.providerId,
      ),
      false,
    );

    const otherOwner = await fetch(`${baseUrl}/api/provider/profile`, {
      ...patchJson(profileInput),
      headers: {
        "content-type": "application/json",
        ...testAuth("onboarding-other").headers,
      },
    });
    assert.equal(otherOwner.status, 404);

    const duplicate = await fetch(`${baseUrl}/api/provider/profile`, {
      ...json(profileInput),
      headers: {
        "content-type": "application/json",
        ...testAuth("onboarding-owner").headers,
      },
    });
    assert.equal(duplicate.status, 409);

    const pharmacyWithoutCompliance = await fetch(
      `${baseUrl}/api/provider/profile`,
      {
        ...json({ ...profileInput, kind: "pharmacy", name: "Test Pharmacy" }),
        headers: {
          "content-type": "application/json",
          ...testAuth("onboarding-pharmacy").headers,
        },
      },
    );
    assert.equal(pharmacyWithoutCompliance.status, 400);

    const pharmacy = await request<{
      providerId: string;
      status: string;
      pharmacyComplianceRequired: boolean;
    }>("/api/provider/profile", {
      ...json({
        ...profileInput,
        kind: "pharmacy",
        name: "Test Pharmacy",
        pharmacyComplianceAcknowledged: true,
      }),
      ...testAuth("onboarding-pharmacy"),
    });
    assert.equal(pharmacy.status, "pending_compliance");
    assert.equal(pharmacy.pharmacyComplianceRequired, true);

    for (const invalidInput of [
      { ...profileInput, contactEmail: "not-an-email" },
      { ...profileInput, serviceArea: "  " },
    ]) {
      const invalid = await fetch(`${baseUrl}/api/provider/profile`, {
        ...json(invalidInput),
        headers: {
          "content-type": "application/json",
          ...testAuth("onboarding-trades").headers,
        },
      });
      assert.equal(invalid.status, 400);
    }

    const tradesWithoutProfessionalCategory = await fetch(
      `${baseUrl}/api/provider/profile`,
      {
        ...json({ ...profileInput, kind: "trades", name: "Test Trades" }),
        headers: {
          "content-type": "application/json",
          ...testAuth("onboarding-trades").headers,
        },
      },
    );
    assert.equal(tradesWithoutProfessionalCategory.status, 400);

    await provisionDriverFixture("onboarding-driver", ["rides"]);
    const driverCannotCreate = await fetch(`${baseUrl}/api/provider/profile`, {
      ...json(profileInput),
      headers: {
        "content-type": "application/json",
        ...testAuth("onboarding-driver").headers,
      },
    });
    assert.equal(driverCannotCreate.status, 403);
  },
  { timeout: 60_000 },
);

test(
  "hardens self-onboarding, approval, ownership, and review across every provider category",
  async () => {
    const categories = [
      "food",
      "pharmacy",
      "grocery",
      "parcel",
      "laundry",
      "trades",
      "shopping",
    ] as const;
    const profileInputs = new Map<string, Record<string, unknown>>();
    const profiles = new Map<string, { providerId: string; status: string }>();

    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      assert.equal(canUseSeededProviderProfiles(), false);
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
    assert.equal(canUseSeededProviderProfiles(), true);

    for (const kind of categories) {
      const userId = `hardening-provider-${kind}`;
      const input = {
        name: `Hardening ${kind} provider`,
        kind,
        serviceArea: "Sydney metro",
        contactEmail: `${kind}@hardening.test`,
        contactPhone: "0400000000",
        isOpen: true,
        services: [`${kind} service`],
        offerings: [{
          name: kind === "parcel" ? "Small parcel delivery" : `${kind} offering`,
          description: `Verified ${kind} catalog offering`,
          category: kind === "trades" ? "Electrician" : `${kind} category`,
          price: 17,
        }],
        ...(kind === "pharmacy"
          ? { pharmacyComplianceAcknowledged: true }
          : {}),
        ...(kind === "trades"
          ? { professionalCategory: "Electrician" }
          : {}),
      };
      profileInputs.set(kind, input);

      const profile = await request<{ providerId: string; status: string }>(
        "/api/provider/profile",
        {
          ...json(input),
          ...testAuth(userId),
        },
      );
      profiles.set(kind, profile);
      assert.equal(
        profile.status,
        kind === "pharmacy" ? "pending_compliance" : "pending_review",
      );
      await markAccountStripeReady(userId, "provider");
      await moveLinkedLeadToUnderReview(userId);

      const pendingAccess = await fetch(
        `${baseUrl}/api/orders?scope=provider&kind=${kind}`,
        testAuth(userId, "provider"),
      );
      assert.equal(pendingAccess.status, 403);

      const incompleteReview = approvedProviderReview(kind);
      incompleteReview.checklist = incompleteReview.checklist.slice(1);
      incompleteReview.evidenceReferences =
        incompleteReview.evidenceReferences.slice(1);
      const unverifiedApproval = await fetch(
        `${baseUrl}/api/admin/provider-profiles/${profile.providerId}/decision`,
        {
          ...patchJson(incompleteReview),
          headers: {
            "content-type": "application/json",
            ...testAuth("approval-admin", "admin").headers,
          },
        },
      );
      assert.equal(unverifiedApproval.status, 409);

      const approved = await request<{ providerId: string; status: string }>(
        `/api/admin/provider-profiles/${profile.providerId}/decision`,
        {
          ...patchJson(approvedProviderReview(kind)),
          ...testAuth("approval-admin", "admin"),
        },
      );
      assert.equal(approved.status, "active");
      const [review] = await db
        .select()
        .from(marketplaceOnboardingReviews)
        .where(eq(marketplaceOnboardingReviews.subjectId, profile.providerId));
      assert.equal(review?.subjectType, "provider");
      assert.equal(review?.reviewerClerkUserId, testUserId("approval-admin"));
      assert.deepEqual(review?.serviceScopes, [kind]);
      assert.deepEqual(review?.checklist, providerReviewChecks[kind]);
      assert.equal(
        review?.evidenceReferences.length,
        providerReviewChecks[kind]?.length,
      );

      const marketplace = await request<{
        restaurants: Array<{ id: string }>;
        pharmacies: Array<{ id: string }>;
        marketplaceProviders: Array<{ id: string; kind: string }>;
        menu: Array<{ id: string; restaurantId: string; name: string; price: number }>;
        products: Array<{ id: string; pharmacyId: string; name: string; price: number }>;
        marketplaceItems: Array<{
          id: string;
          providerId: string;
          kind: string;
          name: string;
          price: number;
        }>;
      }>("/api/bootstrap");
      const visible =
        kind === "food"
          ? marketplace.restaurants.some(({ id }) => id === profile.providerId)
          : kind === "pharmacy"
            ? marketplace.pharmacies.some(({ id }) => id === profile.providerId)
            : marketplace.marketplaceProviders.some(
                ({ id, kind: providerKind }) =>
                  id === profile.providerId && providerKind === kind,
              );
      assert.equal(visible, true, `${kind} profile was not customer-visible`);

      const item =
        kind === "food"
          ? marketplace.menu.find(
              ({ restaurantId }) => restaurantId === profile.providerId,
            )
          : kind === "pharmacy"
            ? marketplace.products.find(
                ({ pharmacyId }) => pharmacyId === profile.providerId,
              )
            : marketplace.marketplaceItems.find(
                ({ providerId, kind: itemKind }) =>
                  providerId === profile.providerId && itemKind === kind,
              );
      assert.ok(item, `missing approved ${kind} offering`);

      const order = await request<{
        id: string;
        providerId: string;
        items: Array<{ id: string; price: number }>;
      }>("/api/orders", {
        ...json({
          kind,
          providerId: profile.providerId,
          providerName: "client value is not authoritative",
          items: [{
            id: item.id,
            name: "client value is not authoritative",
            price: 999,
            quantity: 1,
          }],
          address: "Hardening customer address",
          deliveryFee: 999,
          ...(kind === "parcel"
            ? {
                pickupAddress: "Hardening parcel pickup",
                deliveryAddress: "Hardening parcel destination",
                parcelSize: "small",
              }
            : {}),
          ...(kind === "laundry"
            ? { pickupAddress: "Hardening laundry pickup" }
            : {}),
          ...(kind === "trades"
            ? {
                description: "Hardening electrical request",
                tradeCategory: "Electrician",
              }
            : {}),
        }),
        ...testAuth("hardening-customer"),
      });
      createdOrderIds.push(order.id);
      await activateTestPayment("order", order.id, "hardening-customer", `hardening-approved-${kind}`);
      assert.equal(order.providerId, profile.providerId);
      assert.equal(order.items[0].id, item.id);
      assert.equal(order.items[0].price, item.price);

      const ownerOrders = await request<
        Array<{ id: string; providerId: string }>
      >(
        `/api/orders?scope=provider&kind=${kind}`,
        testAuth(userId, "provider"),
      );
      assert.equal(ownerOrders.some(({ id }) => id === order.id), true);
      assert.equal(
        ownerOrders.every(({ providerId }) => providerId === profile.providerId),
        true,
      );
    }

    const groceryProfile = profiles.get("grocery")!;
    const groceryInput = profileInputs.get("grocery")!;
    const resubmitted = await request<{ status: string }>(
      "/api/provider/profile",
      {
        ...patchJson({ ...groceryInput, name: "Hardening grocery provider updated" }),
        ...testAuth("hardening-provider-grocery"),
      },
    );
    assert.equal(resubmitted.status, "pending_review");

    const afterEdit = await request<{
      marketplaceProviders: Array<{ id: string }>;
    }>("/api/bootstrap");
    assert.equal(
      afterEdit.marketplaceProviders.some(
        ({ id }) => id === groceryProfile.providerId,
      ),
      false,
    );
    const editedAccess = await fetch(
      `${baseUrl}/api/orders?scope=provider&kind=grocery`,
      testAuth("hardening-provider-grocery", "provider"),
    );
    assert.equal(editedAccess.status, 403);

    await moveLinkedLeadToUnderReview("hardening-provider-grocery");
    await request(
      `/api/admin/provider-profiles/${groceryProfile.providerId}/decision`,
      {
        ...patchJson(approvedProviderReview("grocery")),
        ...testAuth("approval-admin", "admin"),
      },
    );
    for (const status of ["rejected", "suspended"] as const) {
      await db
        .update(marketplaceProviderProfiles)
        .set({ status, updatedAt: new Date() })
        .where(
          eq(
            marketplaceProviderProfiles.providerId,
            groceryProfile.providerId,
          ),
        );
      const blocked = await fetch(
        `${baseUrl}/api/orders?scope=provider&kind=grocery`,
        testAuth("hardening-provider-grocery", "provider"),
      );
      assert.equal(blocked.status, 403, `${status} provider retained access`);
    }
  },
  { timeout: 60_000 },
);

test("keeps genuine provider compliance strict while excluding the allowlisted TEST/DEMO provider from public discovery", async () => {
  const testDemoProviderId =
    "provider-1d09f0e6-0c36-4b11-9e55-a76a5a8b6770";
  const testDemoOwner = "nabya-test-kitchen-owner";
  const testDemoOwnerId = testUserId(testDemoOwner);
  const testDemoLeadId = `ACQ-TEST-DEMO-${runId}`;
  const dormantHistoricalDriverId = `driver-test-demo-historical-${runId}`;
  createdProviderProfileIds.push(testDemoProviderId);
  createdAcquisitionLeadIds.push(testDemoLeadId);
  createdDriverProfileIds.push(dormantHistoricalDriverId);

  await db.insert(marketplaceProviderProfiles).values({
    providerId: testDemoProviderId,
    name: "Nabya Test Kitchen",
    kind: "food",
    serviceArea: "Sydney CBD",
    contactEmail: "test-kitchen@demo.nabya.invalid",
    contactPhone: "test-demo-only",
    isOpen: true,
    services: ["TEST/DEMO meals"],
    offerings: [{
      name: "TEST/DEMO meal",
      description: "Synthetic test offering",
      category: "TEST/DEMO",
      price: 10,
    }],
    pharmacyComplianceAcknowledged: false,
    status: "pending_review",
  });
  await db.insert(marketplaceProviderAccounts).values({
    clerkUserId: testDemoOwnerId,
    providerId: testDemoProviderId,
    status: "active",
  });
  await db.insert(marketplaceAcquisitionLeads).values({
    id: testDemoLeadId,
    category: "food",
    stage: "information_submitted",
    source: "TEST/DEMO regression fixture",
    businessName: "Nabya Test Kitchen",
    email: "test-kitchen@demo.nabya.invalid",
    normalizedName: "nabya test kitchen",
    normalizedEmail: "test-kitchen@demo.nabya.invalid",
    linkedClerkUserId: testDemoOwnerId,
    linkedProviderId: testDemoProviderId,
    independentProviderAcknowledged: true,
  });
  await db.insert(marketplaceDriverProfiles).values({
    driverId: dormantHistoricalDriverId,
    name: "Historical TEST/DEMO owner placeholder",
    serviceArea: "Sydney",
    contactEmail: "test-demo-owner@historical.nabya.invalid",
    contactPhone: "historical-placeholder",
    vehicle: "Historical placeholder",
    registration: `DEMO-HIST-${runId.slice(0, 8)}`,
    services: ["rides"],
    available: false,
    transportRequirementsAcknowledged: false,
    status: "pending_review",
  });
  await db.insert(marketplaceDriverAccounts).values({
    clerkUserId: testDemoOwnerId,
    driverId: dormantHistoricalDriverId,
    status: "active",
  });

  const normalPathWithoutEvidence = await fetch(
    `${baseUrl}/api/admin/provider-profiles/${testDemoProviderId}/decision`,
    {
      ...patchJson({
        decision: "approve",
        reason: "Attempted normal approval without genuine evidence.",
        checklist: [],
        evidenceReferences: [],
      }),
      headers: {
        "content-type": "application/json",
        ...testAuth("approval-admin", "admin").headers,
      },
    },
  );
  assert.equal(normalPathWithoutEvidence.status, 409);

  const ordinaryProvider = await request<{ providerId: string }>(
    "/api/provider/profile",
    {
      ...json({
        name: `Genuine provider ${runId}`,
        kind: "food",
        serviceArea: "Sydney CBD",
        contactEmail: `genuine-${runId}@example.com`,
        contactPhone: "0400000099",
        isOpen: false,
        services: ["Prepared meals"],
        offerings: [{
          name: "Prepared meal",
          description: "Genuine provider regression fixture",
          category: "Meals",
          price: 20,
        }],
      }),
      ...testAuth("genuine-demo-bypass-owner"),
    },
  );
  const realProviderDemoAttempt = await fetch(
    `${baseUrl}/api/admin/test-demo/provider-profiles/${ordinaryProvider.providerId}/approve`,
    {
      ...patchJson({
        confirmation: "APPROVE TEST/DEMO PROVIDER",
        reason: "Attempted TEST/DEMO bypass for a genuine provider.",
      }),
      headers: {
        "content-type": "application/json",
        ...testAuth("approval-admin", "admin").headers,
      },
    },
  );
  assert.equal(realProviderDemoAttempt.status, 409);
  await db
    .update(marketplaceProviderProfiles)
    .set({ status: "active", updatedAt: new Date() })
    .where(
      eq(
        marketplaceProviderProfiles.providerId,
        ordinaryProvider.providerId,
      ),
    );
  await db
    .update(marketplaceAcquisitionLeads)
    .set({ stage: "active", updatedAt: new Date() })
    .where(
      eq(
        marketplaceAcquisitionLeads.linkedProviderId,
        ordinaryProvider.providerId,
      ),
    );
  const ordinaryAccountWithoutPayout = await request<{
    provider: { id: string } | null;
  }>(
    "/api/provider/account",
    testAuth("genuine-demo-bypass-owner"),
  );
  assert.equal(ordinaryAccountWithoutPayout.provider, null);

  const nonAdminDemoAttempt = await fetch(
    `${baseUrl}/api/admin/test-demo/provider-profiles/${testDemoProviderId}/approve`,
    {
      ...patchJson({
        confirmation: "APPROVE TEST/DEMO PROVIDER",
        reason: "Customer must not approve the TEST/DEMO provider.",
      }),
      headers: {
        "content-type": "application/json",
        ...testAuth("test-demo-customer").headers,
      },
    },
  );
  assert.equal(nonAdminDemoAttempt.status, 404);

  const invalidConfirmation = await fetch(
    `${baseUrl}/api/admin/test-demo/provider-profiles/${testDemoProviderId}/approve`,
    {
      ...patchJson({
        confirmation: "approve",
        reason: "Invalid TEST/DEMO confirmation must fail.",
      }),
      headers: {
        "content-type": "application/json",
        ...testAuth("approval-admin", "admin").headers,
      },
    },
  );
  assert.equal(invalidConfirmation.status, 400);

  const approved = await request<{ providerId: string; status: string }>(
    `/api/admin/test-demo/provider-profiles/${testDemoProviderId}/approve`,
    {
      ...patchJson({
        confirmation: "APPROVE TEST/DEMO PROVIDER",
        reason: "Synthetic Test Kitchen approval for development validation.",
      }),
      ...testAuth("approval-admin", "admin"),
    },
  );
  assert.equal(approved.providerId, testDemoProviderId);
  assert.equal(approved.status, "active");

  const [[review], [account], [lead]] = await Promise.all([
    db
      .select()
      .from(marketplaceOnboardingReviews)
      .where(eq(marketplaceOnboardingReviews.subjectId, testDemoProviderId)),
    db
      .select()
      .from(marketplaceProviderAccounts)
      .where(eq(marketplaceProviderAccounts.providerId, testDemoProviderId)),
    db
      .select()
      .from(marketplaceAcquisitionLeads)
      .where(eq(marketplaceAcquisitionLeads.id, testDemoLeadId)),
  ]);
  assert.match(
    review?.reason ?? "",
    /^\[TEST\/DEMO APPROVAL — NO EXTERNAL COMPLIANCE EVIDENCE CLAIMED\]/,
  );
  assert.deepEqual(review?.checklist, ["test_demo_provider_only"]);
  assert.deepEqual(review?.evidenceReferences, []);
  assert.equal(account?.stripeAccountId, null);
  assert.equal(account?.stripeAccountStatus, "not_started");
  assert.equal(account?.stripeChargesEnabled, false);
  assert.equal(account?.stripePayoutsEnabled, false);
  assert.equal(account?.stripeDetailsSubmitted, false);
  assert.equal(lead?.stage, "active");

  const ownerAccount = await request<{
    provider: { id: string; name: string; kind: string } | null;
  }>("/api/provider/account", testAuth(testDemoOwner));
  assert.deepEqual(ownerAccount.provider, {
    id: testDemoProviderId,
    name: "Nabya Test Kitchen",
    kind: "food",
  });
  const ownerProfile = await request<{
    providerId: string;
    status: string;
  }>("/api/provider/profile", testAuth(testDemoOwner));
  assert.equal(ownerProfile.providerId, testDemoProviderId);
  assert.equal(ownerProfile.status, "active");
  const customerCatalog = await request<{
    restaurants: Array<{ id: string; name: string; open: boolean }>;
    menu: Array<{
      id: string;
      restaurantId: string;
      name: string;
      price: number;
    }>;
  }>("/api/bootstrap", testAuth("test-demo-food-customer", "admin"));
  const customerRestaurant = customerCatalog.restaurants.find(
    ({ id }) => id === testDemoProviderId,
  );
  const customerOffering = customerCatalog.menu.find(
    ({ restaurantId }) => restaurantId === testDemoProviderId,
  );
  assert.equal(customerRestaurant, undefined);
  assert.equal(customerOffering, undefined);
  const customerOrder = await fetch(`${baseUrl}/api/orders`, {
    ...json({
      kind: "food",
      providerId: testDemoProviderId,
      providerName: "Nabya Test Kitchen",
      items: [{
        id: `${testDemoProviderId}-offering-1`,
        name: "TEST/DEMO meal",
        price: 10,
        quantity: 1,
      }],
      address: "NABYA TEST/DEMO customer order",
      deliveryFee: 0,
    }),
    headers: {
      "content-type": "application/json",
      ...testAuth("test-demo-food-customer", "admin").headers,
    },
  });
  assert.equal(customerOrder.status, 400);
  assert.match(
    String((await customerOrder.json()).error),
    /Provider does not match the requested service/,
  );
  const providerDashboardOrders = await fetch(
    `${baseUrl}/api/orders?scope=provider&kind=food`,
    testAuth(testDemoOwner),
  );
  assert.equal(providerDashboardOrders.status, 200);

  const [preservedHistoricalDriverAccount] = await db
    .select()
    .from(marketplaceDriverAccounts)
    .where(eq(marketplaceDriverAccounts.clerkUserId, testDemoOwnerId));
  assert.equal(
    preservedHistoricalDriverAccount?.driverId,
    dormantHistoricalDriverId,
  );
  assert.equal(preservedHistoricalDriverAccount?.stripeAccountId, null);
  assert.equal(
    preservedHistoricalDriverAccount?.stripeAccountStatus,
    "not_started",
  );

  await db
    .update(marketplaceDriverProfiles)
    .set({ available: true, updatedAt: new Date() })
    .where(eq(marketplaceDriverProfiles.driverId, dormantHistoricalDriverId));
  const accountWithRealCourierConflict = await request<{
    provider: { id: string } | null;
  }>("/api/provider/account", testAuth(testDemoOwner));
  assert.equal(accountWithRealCourierConflict.provider, null);
});

test(
  "requires active ownership before exposing any provider category in the catalogue",
  async () => {
    const categories = [
      "food",
      "pharmacy",
      "grocery",
      "parcel",
      "laundry",
      "trades",
      "shopping",
    ] as const;
    const providerIds = categories.map(
      (kind) => `provider-catalog-ownership-${runId}-${kind}`,
    );
    const ownerIds = categories.map((kind) =>
      testUserId(`catalog-ownership-${kind}`),
    );
    const getVisibility = async () => {
      const bootstrap = await request<{
        restaurants: Array<{ id: string }>;
        pharmacies: Array<{ id: string }>;
        marketplaceProviders: Array<{ id: string; kind: string }>;
      }>("/api/bootstrap");
      return new Map(
        categories.map((kind, index) => {
          const providerId = providerIds[index];
          const visible =
            kind === "food"
              ? bootstrap.restaurants.some(({ id }) => id === providerId)
              : kind === "pharmacy"
                ? bootstrap.pharmacies.some(({ id }) => id === providerId)
                : bootstrap.marketplaceProviders.some(
                    ({ id, kind: providerKind }) =>
                      id === providerId && providerKind === kind,
                  );
          return [kind, visible] as const;
        }),
      );
    };

    try {
      await db.insert(marketplaceProviderProfiles).values(
        categories.map((kind, index) => ({
          providerId: providerIds[index],
          name: `Catalogue ownership ${kind}`,
          kind,
          serviceArea: "Sydney metro",
          contactEmail: `${kind}-${runId}@catalogue-ownership.test`,
          contactPhone: "0400000000",
          isOpen: true,
          services: [`${kind} service`],
          offerings: [{
            name: kind === "parcel" ? "Small parcel delivery" : `${kind} offering`,
            category: kind === "trades" ? "Electrician" : `${kind} category`,
            price: 10,
          }],
          pharmacyComplianceAcknowledged: kind === "pharmacy",
          professionalCategory: kind === "trades" ? "Electrician" : null,
          status: "active",
        })),
      );

      const withoutOwners = await getVisibility();
      for (const kind of categories) {
        assert.equal(
          withoutOwners.get(kind),
          false,
          `${kind} profile without an owner was exposed`,
        );
      }

      await db.insert(marketplaceProviderAccounts).values(
        categories.map((_, index) => ({
          clerkUserId: ownerIds[index],
          providerId: providerIds[index],
          status: "suspended",
          stripeAccountId: `acct_catalog_${runId}_${index}`,
          stripeAccountStatus: "active",
          stripeChargesEnabled: true,
          stripePayoutsEnabled: true,
          stripeDetailsSubmitted: true,
        })),
      );
      await db.insert(marketplaceAcquisitionLeads).values(
        categories.map((kind, index) => ({
          id: `lead-catalog-ownership-${runId}-${kind}`,
          category: kind,
          stage: "active",
          source: "integration_fixture",
          businessName: `Catalogue ownership ${kind}`,
          normalizedName: `catalogue ownership ${kind}`,
          linkedClerkUserId: ownerIds[index],
          linkedProviderId: providerIds[index],
        })),
      );
      const withInactiveOwners = await getVisibility();
      for (const kind of categories) {
        assert.equal(
          withInactiveOwners.get(kind),
          false,
          `${kind} profile with an inactive owner was exposed`,
        );
      }

      await db
        .update(marketplaceProviderAccounts)
        .set({ status: "active" })
        .where(inArray(marketplaceProviderAccounts.providerId, providerIds));
      const withActiveOwners = await getVisibility();
      for (const kind of categories) {
        assert.equal(
          withActiveOwners.get(kind),
          true,
          `${kind} profile with an active owner was not exposed`,
        );
      }
    } finally {
      await db
        .delete(marketplaceProviderAccounts)
        .where(inArray(marketplaceProviderAccounts.providerId, providerIds));
      await db
        .delete(marketplaceAcquisitionLeads)
        .where(inArray(marketplaceAcquisitionLeads.linkedProviderId, providerIds));
      await db
        .delete(marketplaceProviderProfiles)
        .where(inArray(marketplaceProviderProfiles.providerId, providerIds));
    }
  },
  { timeout: 60_000 },
);

test(
  "reconciles only legitimate provider and courier acquisition ownership links",
  async () => {
    const providerCategories = [
      "food",
      "pharmacy",
      "grocery",
      "parcel",
      "laundry",
      "trades",
      "shopping",
    ] as const;
    const providerIds = providerCategories.map(
      (category) => `provider-link-reconcile-${runId}-${category}`,
    );
    const providerOwnerIds = providerCategories.map((category) =>
      testUserId(`provider-link-reconcile-${category}`),
    );
    const providerLeadIds = providerCategories.map(
      (category) => `lead-provider-link-reconcile-${runId}-${category}`,
    );
    const driverId = `driver-link-reconcile-${runId}`;
    const driverOwnerId = testUserId("driver-link-reconcile");
    const driverLeadId = `lead-driver-link-reconcile-${runId}`;
    const customerId = testUserId("link-reconcile-customer");
    const customerLeadId = `lead-link-reconcile-customer-${runId}`;
    const mismatchOwnerId = testUserId("link-reconcile-mismatch");
    const mismatchProviderId = `provider-link-reconcile-mismatch-${runId}`;
    const mismatchLeadId = `lead-link-reconcile-mismatch-${runId}`;

    try {
      await db.insert(marketplaceProviderProfiles).values([
        ...providerCategories.map((category, index) => ({
          providerId: providerIds[index],
          name: `Ownership reconciliation ${category}`,
          kind: category,
          serviceArea: "Sydney metro",
          contactEmail: `${category}-${runId}@link-reconcile.test`,
          contactPhone: "0400000000",
          isOpen: true,
          services: [`${category} service`],
          offerings: [
            {
              name: `${category} offering`,
              category:
                category === "trades" ? "Electrician" : `${category} category`,
              price: 25,
            },
          ],
          pharmacyComplianceAcknowledged: category === "pharmacy",
          professionalCategory:
            category === "trades" ? "Electrician" : null,
          status: "active",
        })),
        {
          providerId: mismatchProviderId,
          name: "Ownership reconciliation mismatch",
          kind: "food",
          serviceArea: "Sydney metro",
          contactEmail: `mismatch-${runId}@link-reconcile.test`,
          contactPhone: "0400000000",
          isOpen: true,
          services: ["Prepared meals"],
          offerings: [
            {
              name: "Mismatch meal",
              category: "Meals",
              price: 25,
            },
          ],
          pharmacyComplianceAcknowledged: false,
          professionalCategory: null,
          status: "active",
        },
      ]);
      await db.insert(marketplaceProviderAccounts).values([
        ...providerOwnerIds.map((clerkUserId, index) => ({
          clerkUserId,
          providerId: providerIds[index],
          status: "active",
          stripeAccountId: `acct_link_reconcile_${runId}_${index}`,
          stripeAccountStatus: "active",
          stripeChargesEnabled: true,
          stripePayoutsEnabled: true,
          stripeDetailsSubmitted: true,
        })),
        {
          clerkUserId: mismatchOwnerId,
          providerId: mismatchProviderId,
          status: "active",
          stripeAccountId: `acct_link_reconcile_mismatch_${runId}`,
          stripeAccountStatus: "active",
          stripeChargesEnabled: true,
          stripePayoutsEnabled: true,
          stripeDetailsSubmitted: true,
        },
      ]);
      await db.insert(marketplaceDriverProfiles).values({
        driverId,
        name: "Ownership reconciliation courier",
        serviceArea: "Sydney metro",
        contactEmail: `driver-${runId}@link-reconcile.test`,
        contactPhone: "0400000000",
        vehicle: "Test vehicle",
        registration: `LINK-${runId.slice(0, 6)}`,
        services: ["rides"],
        available: true,
        transportRequirementsAcknowledged: true,
        status: "active",
      });
      await db.insert(marketplaceDriverAccounts).values({
        clerkUserId: driverOwnerId,
        driverId,
        status: "active",
        stripeAccountId: `acct_driver_link_reconcile_${runId}`,
        stripeAccountStatus: "active",
        stripeChargesEnabled: true,
        stripePayoutsEnabled: true,
        stripeDetailsSubmitted: true,
      });
      await db.insert(marketplaceAcquisitionLeads).values([
        ...providerCategories.map((category, index) => ({
          id: providerLeadIds[index],
          category,
          stage: "active",
          source: "integration_fixture",
          businessName: `Ownership reconciliation ${category}`,
          normalizedName: `ownership reconciliation ${category} ${runId}`,
          linkedClerkUserId: providerOwnerIds[index],
        })),
        {
          id: driverLeadId,
          category: "rides",
          stage: "active",
          source: "integration_fixture",
          businessName: "Ownership reconciliation courier",
          normalizedName: `ownership reconciliation courier ${runId}`,
          linkedClerkUserId: driverOwnerId,
        },
        {
          id: customerLeadId,
          category: "food",
          stage: "active",
          source: "integration_fixture",
          businessName: "Unowned customer application",
          normalizedName: `unowned customer application ${runId}`,
          linkedClerkUserId: customerId,
        },
        {
          id: mismatchLeadId,
          category: "food",
          stage: "active",
          source: "integration_fixture",
          businessName: "Mismatched provider application",
          normalizedName: `mismatched provider application ${runId}`,
          linkedClerkUserId: mismatchOwnerId,
          linkedProviderId: `provider-other-owner-${runId}`,
        },
      ]);

      for (let index = 0; index < providerCategories.length; index += 1) {
        const account = await request<{
          provider: { id: string; kind: string } | null;
        }>(
          "/api/provider/account",
          testAuth(`provider-link-reconcile-${providerCategories[index]}`),
        );
        assert.equal(account.provider?.id, providerIds[index]);
        assert.equal(account.provider?.kind, providerCategories[index]);
      }

      const providerLeads = await db
        .select()
        .from(marketplaceAcquisitionLeads)
        .where(inArray(marketplaceAcquisitionLeads.id, providerLeadIds));
      assert.equal(providerLeads.length, providerCategories.length);
      for (const lead of providerLeads) {
        const index = providerLeadIds.indexOf(lead.id);
        assert.equal(lead.linkedProviderId, providerIds[index]);
        assert.equal(lead.linkedClerkUserId, providerOwnerIds[index]);
        assert.equal(lead.linkedDriverId, null);
      }

      const driverAccount = await request<{
        driver: { id: string } | null;
      }>("/api/driver/account", testAuth("driver-link-reconcile", "driver"));
      assert.equal(driverAccount.driver?.id, driverId);
      const [driverLead] = await db
        .select()
        .from(marketplaceAcquisitionLeads)
        .where(eq(marketplaceAcquisitionLeads.id, driverLeadId));
      assert.equal(driverLead?.linkedDriverId, driverId);
      assert.equal(driverLead?.linkedClerkUserId, driverOwnerId);
      assert.equal(driverLead?.linkedProviderId, null);

      const customerProviderAccount = await request<{
        provider: null;
      }>("/api/provider/account", testAuth("link-reconcile-customer"));
      assert.equal(customerProviderAccount.provider, null);
      const customerDriverAccount = await fetch(
        `${baseUrl}/api/driver/account`,
        testAuth("link-reconcile-customer"),
      );
      assert.equal(customerDriverAccount.status, 200);
      // Test mode lists the unclaimed seeded demo drivers, so assert only what
      // this test is about: a plain customer owns no driver profile, and the
      // driver reconciled above is claimed and therefore not offered.
      const customerDriverBody = (await customerDriverAccount.json()) as {
        driver: unknown;
        profile: unknown;
        availableDrivers: { id: string }[];
      };
      assert.equal(customerDriverBody.driver, null);
      assert.equal(customerDriverBody.profile, null);
      assert.equal(
        customerDriverBody.availableDrivers.some((candidate) => candidate.id === driverId),
        false,
      );
      const [customerLead] = await db
        .select()
        .from(marketplaceAcquisitionLeads)
        .where(eq(marketplaceAcquisitionLeads.id, customerLeadId));
      assert.equal(customerLead?.linkedProviderId, null);
      assert.equal(customerLead?.linkedDriverId, null);

      for (const scope of ["provider", "driver"] as const) {
        const denied = await fetch(
          `${baseUrl}/api/orders?scope=${scope}`,
          testAuth(
            "link-reconcile-customer",
            scope === "provider" ? "provider" : "driver",
          ),
        );
        assert.equal(denied.status, 403);
      }

      const mismatch = await fetch(
        `${baseUrl}/api/provider/account`,
        testAuth("link-reconcile-mismatch"),
      );
      assert.equal(mismatch.status, 409);
      const [preservedMismatch] = await db
        .select()
        .from(marketplaceAcquisitionLeads)
        .where(eq(marketplaceAcquisitionLeads.id, mismatchLeadId));
      assert.equal(
        preservedMismatch?.linkedProviderId,
        `provider-other-owner-${runId}`,
      );
    } finally {
      await db
        .delete(marketplaceAcquisitionLeads)
        .where(
          inArray(marketplaceAcquisitionLeads.id, [
            ...providerLeadIds,
            driverLeadId,
            customerLeadId,
            mismatchLeadId,
          ]),
        );
      await db
        .delete(marketplaceProviderAccounts)
        .where(
          inArray(marketplaceProviderAccounts.clerkUserId, [
            ...providerOwnerIds,
            mismatchOwnerId,
          ]),
        );
      await db
        .delete(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.clerkUserId, driverOwnerId));
      await db
        .delete(marketplaceProviderProfiles)
        .where(
          inArray(marketplaceProviderProfiles.providerId, [
            ...providerIds,
            mismatchProviderId,
          ]),
        );
      await db
        .delete(marketplaceDriverProfiles)
        .where(eq(marketplaceDriverProfiles.driverId, driverId));
    }
  },
  { timeout: 60_000 },
);

test(
  "fails courier identity closed for missing inactive or unavailable profiles",
  async () => {
    const driverId = `driver-operational-identity-${runId}`;
    const ownerId = testUserId("operational-driver-identity");
    const deliveryCategories = [
      "food",
      "pharmacy",
      "grocery",
      "parcel",
      "laundry",
      "shopping",
    ] as const;
    const assertOperationalScopes = async (expectedStatus: number) => {
      for (const kind of deliveryCategories) {
        const response = await fetch(
          `${baseUrl}/api/orders?scope=driver&kind=${kind}`,
          testAuth("operational-driver-identity", "driver"),
        );
        assert.equal(
          response.status,
          expectedStatus,
          `${kind} courier scope returned ${response.status}`,
        );
      }
      const rides = await fetch(
        `${baseUrl}/api/rides?scope=driver`,
        testAuth("operational-driver-identity", "driver"),
      );
      assert.equal(rides.status, expectedStatus, "rides courier scope mismatch");
    };

    try {
      await db.insert(marketplaceDriverProfiles).values({
        driverId,
        name: "Operational identity courier",
        serviceArea: "Sydney metro",
        contactEmail: `${runId}@operational-courier.test`,
        contactPhone: "0400000000",
        vehicle: "Test vehicle",
        registration: `OID-${runId.slice(0, 6)}`,
        services: [...deliveryCategories, "rides"],
        available: true,
        transportRequirementsAcknowledged: true,
        status: "active",
      });
      await db.insert(marketplaceDriverAccounts).values({
        clerkUserId: ownerId,
        driverId,
        status: "active",
        stripeAccountId: `acct_operational_${runId}`,
        stripeAccountStatus: "active",
        stripeChargesEnabled: true,
        stripePayoutsEnabled: true,
        stripeDetailsSubmitted: true,
      });
      await db.insert(marketplaceAcquisitionLeads).values({
        id: `lead-operational-${runId}`,
        category: "rides",
        stage: "active",
        source: "integration_fixture",
        businessName: "Operational identity courier",
        normalizedName: "operational identity courier",
        linkedClerkUserId: ownerId,
        linkedDriverId: driverId,
      });

      await assertOperationalScopes(200);
      const trades = await request<Array<{ id: string }>>(
        "/api/orders?scope=driver&kind=trades",
        testAuth("operational-driver-identity", "driver"),
      );
      assert.deepEqual(trades, []);

      await db
        .update(marketplaceDriverProfiles)
        .set({ available: false })
        .where(eq(marketplaceDriverProfiles.driverId, driverId));
      await assertOperationalScopes(403);

      await db
        .update(marketplaceDriverProfiles)
        .set({ status: "pending_review", available: true })
        .where(eq(marketplaceDriverProfiles.driverId, driverId));
      await assertOperationalScopes(403);

      await db
        .delete(marketplaceDriverProfiles)
        .where(eq(marketplaceDriverProfiles.driverId, driverId));
      await assertOperationalScopes(403);
    } finally {
      await db
        .delete(marketplaceDriverAccounts)
        .where(eq(marketplaceDriverAccounts.clerkUserId, ownerId));
      await db
        .delete(marketplaceAcquisitionLeads)
        .where(eq(marketplaceAcquisitionLeads.linkedDriverId, driverId));
      await db
        .delete(marketplaceDriverProfiles)
        .where(eq(marketplaceDriverProfiles.driverId, driverId));
    }
  },
  { timeout: 60_000 },
);

test(
  "onboards real couriers and scopes approved work by ownership and capability",
  async () => {
    const parcelDriverInput = {
      name: "Real Driver Alpha",
      serviceArea: "Sydney metro",
      contactEmail: "driver-alpha@example.test",
      contactPhone: "0400000011",
      vehicle: "Toyota Corolla",
      registration: "NABYA11",
      services: ["parcel", "rides"],
      available: true,
      transportRequirementsAcknowledged: true,
    };
    const foodDriverInput = {
      ...parcelDriverInput,
      name: "Real Driver Beta",
      contactEmail: "driver-beta@example.test",
      registration: "NABYA12",
      services: ["food"],
    };

    await inviteApprovedDriver("real-driver-a", "rides");
    const createdAlpha = await request<{ driverId: string; status: string }>(
      "/api/driver/profile",
      {
        ...json(parcelDriverInput),
        ...testAuth("real-driver-a"),
      },
    );
    assert.match(createdAlpha.driverId, /^driver-/);
    assert.equal(createdAlpha.status, "pending_review");
    await markAccountStripeReady("real-driver-a", "driver");
    await moveLinkedLeadToUnderReview("real-driver-a");

    const pendingAccount = await request<{
      driver: null;
      profile: { driverId: string; status: string };
    }>("/api/driver/account", testAuth("real-driver-a", "driver"));
    assert.equal(pendingAccount.driver, null);
    assert.equal(pendingAccount.profile.driverId, createdAlpha.driverId);
    assert.equal(pendingAccount.profile.status, "pending_review");
    const complianceProfile = await request<{
      vehicleClass: string;
      vehicleClassVerificationStatus: string;
    }>("/api/driver/compliance/profile", {
      method: "PUT",
      body: JSON.stringify({
        vehicleClass: "motor_vehicle_up_to_one_tonne",
        carryingCapacityTonnes: 0.5,
      }),
      ...testAuth("real-driver-a", "driver"),
    });
    assert.equal(complianceProfile.vehicleClass, "motor_vehicle_up_to_one_tonne");
    assert.equal(
      complianceProfile.vehicleClassVerificationStatus,
      "pending_review",
    );
    const pendingQueue = await fetch(
      `${baseUrl}/api/orders?scope=driver`,
      testAuth("real-driver-a", "driver"),
    );
    assert.equal(pendingQueue.status, 403);

    const duplicate = await fetch(`${baseUrl}/api/driver/profile`, {
      ...json(parcelDriverInput),
      headers: {
        "content-type": "application/json",
        ...testAuth("real-driver-a").headers,
      },
    });
    assert.equal(duplicate.status, 409);
    const providerCannotCreate = await fetch(`${baseUrl}/api/driver/profile`, {
      ...json(parcelDriverInput),
      headers: {
        "content-type": "application/json",
        ...testAuth("onboarding-owner", "provider").headers,
      },
    });
    assert.equal(providerCannotCreate.status, 403);

    const pending = await request<Array<{ driverId: string }>>(
      "/api/admin/driver-profiles",
      testAuth("approval-admin", "admin"),
    );
    assert.equal(pending.some(profile => profile.driverId === createdAlpha.driverId), true);
    const unverifiedApproval = await fetch(
      `${baseUrl}/api/admin/driver-profiles/${createdAlpha.driverId}/decision`,
      {
        ...patchJson({ decision: "approve", reason: "Missing courier compliance evidence test." }),
        headers: {
          "content-type": "application/json",
          ...testAuth("approval-admin", "admin").headers,
        },
      },
    );
    assert.equal(unverifiedApproval.status, 409);
    await markAccountStripeReady("real-driver-a", "driver");
    await moveLinkedLeadToUnderReview("real-driver-a");
    await request(
      `/api/admin/driver-profiles/${createdAlpha.driverId}/decision`,
      {
        ...patchJson(approvedCourierReview(parcelDriverInput.services)),
        ...testAuth("approval-admin", "admin"),
      },
    );
    const [ridesReview] = await db
      .select()
      .from(marketplaceOnboardingReviews)
      .where(eq(marketplaceOnboardingReviews.subjectId, createdAlpha.driverId));
    assert.equal(ridesReview?.subjectType, "courier");
    assert.deepEqual(ridesReview?.serviceScopes, ["parcel", "rides"]);
    assert.equal(
      ridesReview?.checklist.includes("rideshare_accreditation_verified"),
      true,
    );
    assert.equal(
      ridesReview?.evidenceReferences.some(
        (evidence) =>
          evidence.check === "rideshare_insurance_verified" &&
          evidence.jurisdiction === "NSW" &&
          evidence.expiresAt === "2035-12-31",
      ),
      true,
    );

    await inviteApprovedDriver("real-driver-b", "food");
    const createdBeta = await request<{ driverId: string }>(
      "/api/driver/profile",
      { ...json(foodDriverInput), ...testAuth("real-driver-b") },
    );
    await markAccountStripeReady("real-driver-b", "driver");
    await moveLinkedLeadToUnderReview("real-driver-b");
    await request(
      `/api/admin/driver-profiles/${createdBeta.driverId}/decision`,
      {
        ...patchJson(approvedCourierReview(foodDriverInput.services)),
        ...testAuth("approval-admin", "admin"),
      },
    );

    const initialInsurance = await request<{
      evidence: unknown[];
      enforcementEnabled: boolean;
      categoryReadiness: Array<{
        category: string;
        readiness: string;
        enforcementEnabled: boolean;
      }>;
    }>("/api/driver/compliance/insurance", testAuth("real-driver-a", "driver"));
    assert.deepEqual(initialInsurance.evidence, []);
    assert.equal(initialInsurance.enforcementEnabled, false);
    assert.equal(
      initialInsurance.categoryReadiness.find(({ category }) => category === "food")
        ?.readiness,
      "missing",
    );
    assert.equal(
      initialInsurance.categoryReadiness.find(
        ({ category }) => category === "pharmacy",
      )?.readiness,
      "not_assessed",
    );

    const realDriverAUserId = testUserId("real-driver-a");
    const firstInsuranceUpload =
      await requestPrivateInsuranceUpload(realDriverAUserId);
    seedPrivateInsuranceObjectForTest(
      realDriverAUserId,
      firstInsuranceUpload.objectPath,
      {
        contentType: "application/pdf",
        sizeBytes: 2048,
      },
    );
    const submittedInsurance = await request<{
      id: string;
      status: string;
      effectiveStatus: string;
      verifiedAt: null;
    }>("/api/driver/compliance/insurance", {
      ...json({
        providerName: "Evidence Provider",
        policyReference: "POLICY-REFERENCE-1",
        coverageStartDate: "2026-08-01",
        coverageExpiryDate: "2027-08-01",
        documentReference: firstInsuranceUpload.objectPath,
        documentName: "personal-accident-evidence.pdf",
        documentContentType: "application/pdf",
        documentSizeBytes: 2048,
        documentChecksum: "checksum-evidence-1",
      }),
      ...testAuth("real-driver-a", "driver"),
    });
    assert.equal(submittedInsurance.status, "submitted");
    assert.equal(submittedInsurance.effectiveStatus, "submitted");
    assert.equal(submittedInsurance.verifiedAt, null);

    const betaInsurance = await request<{ evidence: unknown[] }>(
      "/api/driver/compliance/insurance",
      testAuth("real-driver-b", "driver"),
    );
    assert.deepEqual(betaInsurance.evidence, []);

    const reviewedInsurance = await request<{
      status: string;
      verifiedAt: string;
      verifiedByUserId: string;
    }>(
      `/api/admin/driver-compliance/${createdAlpha.driverId}/insurance/${submittedInsurance.id}/reviews`,
      {
        ...json({
          status: "verified",
          notes: "Evidence metadata reviewed against the authorised checklist.",
        }),
        ...testAuth("approval-admin", "admin"),
      },
    );
    assert.equal(reviewedInsurance.status, "verified");
    assert.ok(reviewedInsurance.verifiedAt);
    assert.equal(
      reviewedInsurance.verifiedByUserId,
      testUserId("approval-admin"),
    );

    await request(
      `/api/admin/driver-compliance/${createdAlpha.driverId}/insurance/${submittedInsurance.id}/reminders`,
      {
        ...json({
          reminderType: "expiry_30_day",
          notes: "Thirty-day reminder recorded as sent.",
        }),
        ...testAuth("approval-admin", "admin"),
      },
    );

    const replacementInsuranceUpload =
      await requestPrivateInsuranceUpload(realDriverAUserId);
    seedPrivateInsuranceObjectForTest(
      realDriverAUserId,
      replacementInsuranceUpload.objectPath,
      {
        contentType: "application/pdf",
        sizeBytes: 3072,
      },
    );
    const replacementInsurance = await request<{
      id: string;
      supersedesEvidenceId: string;
      status: string;
    }>("/api/driver/compliance/insurance", {
      ...json({
        providerName: "Evidence Provider",
        policyReference: "POLICY-REFERENCE-2",
        coverageStartDate: "2027-08-02",
        coverageExpiryDate: "2028-08-01",
        documentReference: replacementInsuranceUpload.objectPath,
        documentName: "replacement-evidence.pdf",
        documentContentType: "application/pdf",
        documentSizeBytes: 3072,
        replacesEvidenceId: submittedInsurance.id,
      }),
      ...testAuth("real-driver-a", "driver"),
    });
    assert.equal(replacementInsurance.status, "submitted");
    assert.equal(
      replacementInsurance.supersedesEvidenceId,
      submittedInsurance.id,
    );

    const insuranceBundle = await request<{
      enforcementEnabled: boolean;
      evidence: Array<{ id: string; status: string }>;
      auditEvents: Array<{ eventType: string; evidenceId: string }>;
      categoryReadiness: Array<{
        category: string;
        readiness: string;
        enforcementEnabled: boolean;
      }>;
    }>(
      `/api/admin/driver-compliance/${createdAlpha.driverId}/insurance`,
      testAuth("approval-admin", "admin"),
    );
    assert.equal(insuranceBundle.enforcementEnabled, false);
    assert.equal(
      insuranceBundle.evidence.find(({ id }) => id === submittedInsurance.id)
        ?.status,
      "superseded",
    );
    assert.equal(
      insuranceBundle.auditEvents.some(
        ({ eventType, evidenceId }) =>
          eventType === "reviewed" && evidenceId === submittedInsurance.id,
      ),
      true,
    );
    assert.equal(
      insuranceBundle.auditEvents.some(
        ({ eventType }) => eventType === "reminder_sent",
      ),
      true,
    );
    assert.equal(
      insuranceBundle.categoryReadiness.find(
        ({ category }) => category === "grocery",
      )?.readiness,
      "pending_review",
    );
    assert.equal(
      insuranceBundle.categoryReadiness.every(
        ({ enforcementEnabled }) => enforcementEnabled === false,
      ),
      true,
    );

    const bootstrap = await request<{
      restaurants: Array<{ id: string; name: string; deliveryFee: number }>;
      menu: Array<{ id: string; name: string; price: number; restaurantId: string }>;
      marketplaceProviders: Array<{
        id: string;
        name: string;
        kind: string;
        deliveryFee: number;
      }>;
      marketplaceItems: Array<{
        id: string;
        name: string;
        price: number;
        kind: string;
        providerId: string;
      }>;
    }>("/api/bootstrap");
    const parcelProvider = bootstrap.marketplaceProviders.find(provider => provider.kind === "parcel");
    const parcelItem = bootstrap.marketplaceItems.find(
      item => item.kind === "parcel" && item.providerId === parcelProvider?.id,
    );
    const restaurant = bootstrap.restaurants[0];
    const foodItem = bootstrap.menu.find(item => item.restaurantId === restaurant?.id);
    assert.ok(parcelProvider);
    assert.ok(parcelItem);
    assert.ok(restaurant);
    assert.ok(foodItem);

    const parcel = await request<{ id: string }>("/api/orders", {
      ...json({
        kind: "parcel",
        providerId: parcelProvider.id,
        providerName: parcelProvider.name,
        items: [{ ...parcelItem, quantity: 1 }],
        address: "Driver capability test",
        pickupAddress: "Sydney pickup",
        deliveryAddress: "Sydney destination",
        parcelSize: "small",
        deliveryFee: parcelProvider.deliveryFee,
      }),
      ...testAuth("real-driver-customer"),
    });
    const food = await request<{ id: string }>("/api/orders", {
      ...json({
        kind: "food",
        providerId: restaurant.id,
        providerName: restaurant.name,
        items: [{ ...foodItem, quantity: 1 }],
        address: "Driver capability test",
        deliveryFee: restaurant.deliveryFee,
      }),
      ...testAuth("real-driver-customer"),
    });
    createdOrderIds.push(parcel.id, food.id);
    await activateTestPayment("order", parcel.id, "real-driver-customer", "real-driver-parcel");
    await activateTestPayment("order", food.id, "real-driver-customer", "real-driver-food");
    for (const status of ["accepted", "preparing", "ready"]) {
      await request(`/api/orders/${food.id}/status`, {
        ...patchJson({ status }),
        ...testAuth("approval-admin", "admin"),
      });
    }
    const ride = await request<{ id: string }>("/api/rides", {
      ...json({
        pickup: "Driver ride pickup",
        destination: "Driver ride destination",
        distance: 4,
        duration: "12 mins",
        fare: 20,
      }),
      ...testAuth("real-driver-customer"),
    });
    createdRideIds.push(ride.id);
    await activateTestPayment("ride", ride.id, "real-driver-customer", "real-driver-ride");

    const alphaOffers = await request<Array<{ id: string; kind: string }>>(
      "/api/orders?scope=driver",
      testAuth("real-driver-a", "driver"),
    );
    assert.equal(alphaOffers.some(order => order.id === parcel.id), true);
    assert.equal(alphaOffers.some(order => order.id === food.id), false);
    assert.equal(alphaOffers.some(order => order.kind === "trades"), false);
    const betaOffers = await request<Array<{ id: string }>>(
      "/api/orders?scope=driver",
      testAuth("real-driver-b", "driver"),
    );
    assert.equal(betaOffers.some(order => order.id === food.id), true);
    assert.equal(betaOffers.some(order => order.id === parcel.id), false);
    const alphaRides = await request<Array<{ id: string }>>(
      "/api/rides?scope=driver",
      testAuth("real-driver-a", "driver"),
    );
    assert.equal(alphaRides.some(candidate => candidate.id === ride.id), true);
    const betaRides = await request<Array<{ id: string }>>(
      "/api/rides?scope=driver",
      testAuth("real-driver-b", "driver"),
    );
    assert.equal(betaRides.some(candidate => candidate.id === ride.id), false);

    await request(`/api/requests/${parcel.id}/decision`, {
      ...patchJson({ decision: "accept" }),
      ...testAuth("real-driver-a", "driver"),
    });
    const workerBundle = await request<{
      driverId: string;
      engagements: Array<{
        orderId: string;
        vehicleClassSnapshot: string;
        acceptedAt: string;
      }>;
    }>("/api/driver/compliance", testAuth("real-driver-a", "driver"));
    assert.equal(workerBundle.driverId, createdAlpha.driverId);
    assert.equal(
      workerBundle.engagements.some(
        (engagement) =>
          engagement.orderId === parcel.id &&
          engagement.vehicleClassSnapshot ===
            "motor_vehicle_up_to_one_tonne" &&
          Boolean(engagement.acceptedAt),
      ),
      true,
    );
    const feedback = await request<{ recordType: string; source: string }>(
      "/api/driver/compliance/feedback",
      {
        ...json({
          title: "Delivery process feedback",
          message: "Please review the collection instructions.",
        }),
        ...testAuth("real-driver-a", "driver"),
      },
    );
    assert.equal(feedback.recordType, "feedback");
    assert.equal(feedback.source, "worker");
    const adminBundle = await request<{ driverId: string }>(
      `/api/admin/driver-compliance/${createdAlpha.driverId}`,
      testAuth("approval-admin", "admin"),
    );
    assert.equal(adminBundle.driverId, createdAlpha.driverId);
    await request(`/api/requests/${ride.id}/decision`, {
      ...patchJson({ decision: "accept" }),
      ...testAuth("real-driver-a", "driver"),
    });
    const betaAfterClaim = await request<Array<{ id: string }>>(
      "/api/orders?scope=driver",
      testAuth("real-driver-b", "driver"),
    );
    assert.equal(betaAfterClaim.some(order => order.id === parcel.id), false);

    await request("/api/driver/availability", {
      ...patchJson({ available: false }),
      ...testAuth("real-driver-a", "driver"),
    });
    const offlineAssignedOrders = await fetch(
      `${baseUrl}/api/orders?scope=driver`,
      testAuth("real-driver-a", "driver"),
    );
    const offlineAssignedRides = await fetch(
      `${baseUrl}/api/rides?scope=driver`,
      testAuth("real-driver-a", "driver"),
    );
    assert.equal(offlineAssignedOrders.status, 403);
    assert.equal(offlineAssignedRides.status, 403);

    const resubmitted = await request<{ status: string }>(
      "/api/driver/profile",
      {
        ...patchJson({ ...parcelDriverInput, vehicle: "Updated vehicle" }),
        ...testAuth("real-driver-a", "driver"),
      },
    );
    assert.equal(resubmitted.status, "pending_review");
    const blockedAfterEdit = await fetch(
      `${baseUrl}/api/orders?scope=driver`,
      testAuth("real-driver-a", "driver"),
    );
    assert.equal(blockedAfterEdit.status, 403);
  },
  { timeout: 60_000 },
);

test("persists semantic Australian transaction locations without external geocoding", async () => {
  const bootstrap = await request<{
    restaurants: Array<{ id: string; name: string; deliveryFee: number }>;
    menu: Array<{ id: string; name: string; price: number; restaurantId: string }>;
  }>("/api/bootstrap", testAuth("phase4-location-customer"));
  const restaurant = bootstrap.restaurants[0];
  const item = bootstrap.menu.find(
    (candidate) => candidate.restaurantId === restaurant.id,
  );
  assert.ok(restaurant);
  assert.ok(item);

  const order = await request<{
    id: string;
    locations: Array<{
      locationType: string;
      address: string;
      latitude: number | null;
      longitude: number | null;
      jurisdictionCode: string | null;
      source: string;
    }>;
  }>("/api/orders", {
    ...json({
      kind: "food",
      providerId: restaurant.id,
      providerName: restaurant.name,
      items: [{ id: item.id, name: item.name, price: item.price, quantity: 1 }],
      address: "2 Customer Delivery Street, Sydney NSW",
      deliveryFee: restaurant.deliveryFee,
      locations: [
        {
          locationType: "provider_pickup",
          address: "1 Provider Street, Sydney NSW",
          latitude: -33.8688,
          longitude: 151.2093,
          jurisdictionCode: "NSW",
          source: "geocoded",
        },
        {
          locationType: "customer_delivery",
          address: "2 Customer Delivery Street, Sydney NSW",
          latitude: -33.8708,
          longitude: 151.2068,
          jurisdictionCode: "NSW",
          source: "device",
        },
      ],
    }),
    ...testAuth("phase4-location-customer"),
  });
  createdOrderIds.push(order.id);

  assert.deepEqual(
    [...order.locations]
      .sort((a, b) => a.locationType.localeCompare(b.locationType))
      .map(({ locationType, latitude, longitude, jurisdictionCode, source }) => ({
        locationType,
        latitude,
        longitude,
        jurisdictionCode,
        source,
      })),
    [
      {
        locationType: "customer_delivery",
        latitude: -33.8708,
        longitude: 151.2068,
        jurisdictionCode: "NSW",
        source: "device",
      },
      {
        locationType: "provider_pickup",
        latitude: -33.8688,
        longitude: 151.2093,
        jurisdictionCode: "NSW",
        source: "geocoded",
      },
    ],
  );
  const stored = await db
    .select()
    .from(marketplaceTransactionLocations)
    .where(eq(marketplaceTransactionLocations.resourceId, order.id));
  assert.equal(stored.length, 2);
  assert.deepEqual(
    stored
      .sort((a, b) => a.locationType.localeCompare(b.locationType))
      .map(({ locationType, latitude, longitude, jurisdictionCode }) => ({
        locationType,
        latitude: latitude === null ? null : Number(latitude),
        longitude: longitude === null ? null : Number(longitude),
        jurisdictionCode,
      })),
    [
      {
        locationType: "customer_delivery",
        latitude: -33.8708,
        longitude: 151.2068,
        jurisdictionCode: "NSW",
      },
      {
        locationType: "provider_pickup",
        latitude: -33.8688,
        longitude: 151.2093,
        jurisdictionCode: "NSW",
      },
    ],
  );
});

test("scopes tracking reads to owners and assigned workers, with deterministic navigation", async () => {
  const workerOwner = "phase4-tracking-worker";
  const spoofOwner = "phase4-tracking-spoof";
  const customerOwner = "phase4-tracking-customer";
  const otherCustomerOwner = "phase4-tracking-other-customer";
  const workerId = await provisionDriverFixture(workerOwner, ["parcel", "rides"]);
  await provisionDriverFixture(spoofOwner, ["parcel", "rides"]);
  const [customerId, otherCustomerId] = [
    testUserId(customerOwner),
    testUserId(otherCustomerOwner),
  ];
  const orderId = await createTrackingOrderFixture({
    label: "assigned",
    customerId,
    driverId: workerId,
  });
  await db.insert(marketplaceTransactionLocations).values([
    {
      id: `LOC-${runId}-tracking-pickup`,
      resourceType: "order",
      resourceId: orderId,
      locationType: "sender_pickup",
      address: "1 Sender Street, Sydney NSW",
      jurisdictionCode: "NSW",
      latitude: "-33.8688",
      longitude: "151.2093",
      source: "manual",
    },
    {
      id: `LOC-${runId}-tracking-destination`,
      resourceType: "order",
      resourceId: orderId,
      locationType: "recipient_delivery",
      address: "2 Recipient Street, Sydney NSW",
      jurisdictionCode: "NSW",
      latitude: "-33.8708",
      longitude: "151.2068",
      source: "manual",
    },
  ]);

  const update = await request<{
    availability: string;
    position: { latitude: number; longitude: number; jurisdictionCode: string } | null;
  }>(`/api/tracking/order/${orderId}/location`, {
    ...json({
      latitude: -33.8692,
      longitude: 151.2081,
      accuracyMeters: 8,
      state: "at_pickup",
    }),
    ...testAuth(workerOwner, "driver"),
  });
  assert.equal(update.availability, "current");
  assert.deepEqual(update.position, {
    latitude: -33.8692,
    longitude: 151.2081,
    jurisdictionCode: "NSW",
  });

  const ownedSnapshot = await request<{
    availability: string;
    position: { latitude: number; longitude: number } | null;
  }>(`/api/tracking/order/${orderId}`, testAuth(customerOwner));
  assert.equal(ownedSnapshot.availability, "current");
  assert.deepEqual(ownedSnapshot.position, {
    latitude: -33.8692,
    longitude: 151.2081,
    jurisdictionCode: "NSW",
  });
  const crossUserSnapshot = await fetch(
    `${baseUrl}/api/tracking/order/${orderId}`,
    testAuth(otherCustomerOwner),
  );
  assert.equal(crossUserSnapshot.status, 404);

  const spoofedUpdate = await fetch(
    `${baseUrl}/api/tracking/order/${orderId}/location`,
    {
      ...json({
        latitude: -33.8692,
        longitude: 151.2081,
        state: "in_transit",
      }),
      headers: {
        "content-type": "application/json",
        ...testAuth(spoofOwner, "driver").headers,
      },
    },
  );
  assert.equal(spoofedUpdate.status, 404);

  const navigation = await request<{
    resourceId: string;
    legs: Array<{
      locationType: string;
      address: string;
      position: {
        latitude: number;
        longitude: number;
        jurisdictionCode: string;
      } | null;
    }>;
  }>(`/api/tracking/order/${orderId}/navigation`, testAuth(workerOwner, "driver"));
  assert.equal(navigation.resourceId, orderId);
  assert.deepEqual(
    navigation.legs.map(({ locationType, address, position }) => ({
      locationType,
      address,
      position,
    })),
    [
      {
        locationType: "sender_pickup",
        address: "1 Sender Street, Sydney NSW",
        position: {
          latitude: -33.8688,
          longitude: 151.2093,
          jurisdictionCode: "NSW",
        },
      },
      {
        locationType: "recipient_delivery",
        address: "2 Recipient Street, Sydney NSW",
        position: {
          latitude: -33.8708,
          longitude: 151.2068,
          jurisdictionCode: "NSW",
        },
      },
    ],
  );

  const unassignedId = await createTrackingOrderFixture({
    label: "unassigned",
    customerId: customerId,
  });
  const unassignedUpdate = await fetch(
    `${baseUrl}/api/tracking/order/${unassignedId}/location`,
    {
      ...json({
        latitude: -33.8692,
        longitude: 151.2081,
        state: "at_pickup",
      }),
      headers: {
        "content-type": "application/json",
        ...testAuth(workerOwner, "driver").headers,
      },
    },
  );
  assert.equal(unassignedUpdate.status, 404);

  const stopped = await fetch(
    `${baseUrl}/api/tracking/order/${orderId}/location`,
    {
      method: "DELETE",
      headers: testAuth(workerOwner, "driver").headers,
    },
  );
  assert.equal(stopped.status, 204);
  const [stoppedRow] = await db
    .select()
    .from(marketplaceCurrentLiveTracking)
    .where(eq(marketplaceCurrentLiveTracking.resourceId, orderId));
  assert.ok(stoppedRow);
  assert.equal(stoppedRow.latitude, null);
  assert.equal(stoppedRow.longitude, null);
  assert.equal(stoppedRow.state, "not_tracking");
  assert.ok(stoppedRow.stoppedAt);
});

test("completion, cancellation, stale snapshots, and cascade cleanup clear precise coordinates", async () => {
  const workerOwner = "phase4-lifecycle-worker";
  const customerOwner = "phase4-lifecycle-customer";
  const workerId = await provisionDriverFixture(workerOwner, ["parcel"]);
  const customerId = testUserId(customerOwner);
  const completedId = await createTrackingOrderFixture({
    label: "completed",
    customerId,
    driverId: workerId,
    status: "in_transit",
  });
  const cancelledId = await createTrackingOrderFixture({
    label: "cancelled",
    customerId,
    status: "awaiting_payment",
  });
  const staleId = await createTrackingOrderFixture({
    label: "stale",
    customerId,
    status: "ready",
  });
  const unpaidCompletion = await fetch(`${baseUrl}/api/orders/${completedId}/status`, {
    ...patchJson({ status: "delivered" }),
    headers: { "content-type": "application/json", ...testAuth(workerOwner, "driver").headers },
  });
  assert.equal(unpaidCompletion.status, 409, "A paid flag without bound payment proof must not permit completion");
  const proofId = `tracking-proof-${runId}`;
  await db.insert(marketplacePaymentAttempts).values({
    id: proofId, resourceType: "order", resourceId: completedId, customerId,
    amountCents: 1500, currency: "aud", idempotencyKey: proofId,
    stripeMode: "test", status: "paid", captureStatus: "succeeded",
  });
  createdPaymentAttemptIds.push(proofId);
  await db.update(marketplaceOrders).set({ paymentId: proofId }).where(eq(marketplaceOrders.id, completedId));
  await db.update(marketplaceOrders).set({ paymentStatus: "not_started" }).where(eq(marketplaceOrders.id, cancelledId));
  const locationRows = [
    {
      id: `TRK-${runId}-completed`,
      resourceType: "order" as const,
      resourceId: completedId,
      workerType: "driver",
      workerId,
      state: "in_transit",
      latitude: "-33.8688",
      longitude: "151.2093",
      accuracyMeters: "5",
      recordedAt: new Date(),
      expiresAt: new Date(Date.now() + 120_000),
    },
    {
      id: `TRK-${runId}-cancelled`,
      resourceType: "order" as const,
      resourceId: cancelledId,
      workerType: "driver",
      workerId,
      state: "approaching_pickup",
      latitude: "-33.8708",
      longitude: "151.2068",
      accuracyMeters: "5",
      recordedAt: new Date(),
      expiresAt: new Date(Date.now() + 120_000),
    },
    {
      id: `TRK-${runId}-stale`,
      resourceType: "order" as const,
      resourceId: staleId,
      workerType: "driver",
      workerId,
      state: "in_transit",
      latitude: "-33.8720",
      longitude: "151.2040",
      accuracyMeters: "5",
      recordedAt: new Date(Date.now() - 121_000),
      expiresAt: new Date(Date.now() - 1_000),
    },
  ];
  await db.insert(marketplaceCurrentLiveTracking).values(locationRows);

  const clearedWithoutRead = await clearExpiredLiveTrackingPositions();
  assert.ok(clearedWithoutRead.some(({ id }) => id === `TRK-${runId}-stale`));
  const staleSnapshot = await request<{
    availability: string;
    position: unknown;
  }>(`/api/tracking/order/${staleId}`, testAuth(customerOwner));
  assert.equal(staleSnapshot.availability, "stale");
  assert.equal(staleSnapshot.position, null);
  const [staleRow] = await db
    .select()
    .from(marketplaceCurrentLiveTracking)
    .where(eq(marketplaceCurrentLiveTracking.resourceId, staleId));
  assert.equal(staleRow.latitude, null);
  assert.equal(staleRow.longitude, null);
  assert.ok(staleRow.stoppedAt);

  await request(`/api/orders/${completedId}/status`, {
    ...patchJson({ status: "delivered" }),
    ...testAuth(workerOwner, "driver"),
  });
  await request(`/api/orders/${cancelledId}/status`, {
    ...patchJson({ status: "cancelled" }),
    ...testAuth(customerOwner),
  });
  const lifecycleRows = await db
    .select()
    .from(marketplaceCurrentLiveTracking)
    .where(
      inArray(marketplaceCurrentLiveTracking.resourceId, [
        completedId,
        cancelledId,
      ]),
    );
  assert.equal(lifecycleRows.length, 2);
  for (const row of lifecycleRows) {
    assert.equal(row.latitude, null);
    assert.equal(row.longitude, null);
    assert.equal(row.accuracyMeters, null);
    assert.equal(row.recordedAt, null);
    assert.ok(row.stoppedAt);
    assert.ok(["completed", "cancelled"].includes(row.state));
  }
});

test("keeps Standard and Premium review states independent and rejects unavailable Premium requests", async () => {
  const workerOwner = "phase4-eligibility-worker";
  const driverId = await provisionDriverFixture(workerOwner, ["rides"]);
  createdEligibilityDriverIds.push(driverId);
  const currentYear = new Date().getUTCFullYear();
  const submitted = await request<{
    driverId: string;
    standard: { eligible: boolean; reviewStatus: string };
    premium: { eligible: boolean; reviewStatus: string };
  }>("/api/driver/rides/eligibility", {
    ...json({
      jurisdictionCode: "NSW",
      vehicleYear: currentYear,
      doors: 4,
      seats: 5,
      registrationStatus: "verified",
      ctpStatus: "verified",
      roadworthinessStatus: "verified",
      rideshareInsuranceStatus: "verified",
      seatbeltsWorking: true,
      windowsWorking: true,
      climateControlWorking: true,
      safeConditionAttested: true,
      cleanInteriorAttested: true,
      bodySuitableAttested: true,
      premiumApprovedVehicle: true,
      premiumExcellentPresentation: true,
      premiumInterior: true,
      premiumClimateControl: true,
    }),
    method: "PUT",
    ...testAuth(workerOwner, "driver"),
  });
  assert.equal(submitted.driverId, driverId);
  assert.equal(submitted.standard.eligible, true);
  assert.equal(submitted.premium.eligible, true);
  assert.equal(submitted.standard.reviewStatus, "pending_review");
  assert.equal(submitted.premium.reviewStatus, "pending_review");

  const standardApprovedResponse = await fetch(
    `${baseUrl}/api/admin/driver-rides/${driverId}/eligibility`,
    {
      ...patchJson({ tier: "standard", decision: "approved" }),
      headers: {
        "content-type": "application/json",
        ...testAuth("approval-admin", "admin").headers,
      },
    },
  );
  if (standardApprovedResponse.status !== 200) {
    assert.fail(await standardApprovedResponse.text());
  }
  const standardApproved = await standardApprovedResponse.json() as {
    standard: { reviewStatus: string };
    premium: { reviewStatus: string };
  };
  assert.equal(standardApproved.standard.reviewStatus, "approved");
  assert.equal(standardApproved.premium.reviewStatus, "pending_review");

  const premiumRejectedResponse = await fetch(
    `${baseUrl}/api/admin/driver-rides/${driverId}/eligibility`,
    {
      ...patchJson({ tier: "premium", decision: "rejected" }),
      headers: {
        "content-type": "application/json",
        ...testAuth("approval-admin", "admin").headers,
      },
    },
  );
  if (premiumRejectedResponse.status !== 200) {
    assert.fail(await premiumRejectedResponse.text());
  }
  const premiumRejected = await premiumRejectedResponse.json() as {
    standard: { reviewStatus: string };
    premium: { reviewStatus: string };
  };
  assert.equal(premiumRejected.standard.reviewStatus, "approved");
  assert.equal(premiumRejected.premium.reviewStatus, "rejected");

  const premiumRide = await fetch(`${baseUrl}/api/rides`, {
    ...json({
      pickup: "Premium pickup, Sydney NSW",
      destination: "Premium destination, Sydney NSW",
      distance: 4,
      duration: "12 mins",
      rideTier: "premium",
    }),
    headers: {
      "content-type": "application/json",
      ...testAuth("phase4-premium-customer").headers,
    },
  });
  assert.equal(premiumRide.status, 409);
  assert.deepEqual(await premiumRide.json(), {
    error: "No eligible Premium driver is currently available for this pickup",
  });

  const premiumApprovedResponse = await fetch(
    `${baseUrl}/api/admin/driver-rides/${driverId}/eligibility`,
    {
      ...patchJson({ tier: "premium", decision: "approved" }),
      headers: {
        "content-type": "application/json",
        ...testAuth("premium-approval-admin", "admin").headers,
      },
    },
  );
  assert.equal(premiumApprovedResponse.status, 200);
  const routeQuoteResponse = await fetch(`${baseUrl}/api/location/route`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      from: {
        latitude: -33.805638041257,
        longitude: 151.02336643777,
        jurisdictionCode: "NSW",
      },
      to: {
        latitude: -32.981235996346,
        longitude: 151.691682316219,
        jurisdictionCode: "NSW",
      },
    }),
  });
  assert.equal(routeQuoteResponse.status, 200);
  const routeQuote = (await routeQuoteResponse.json()) as {
    standardFare: number;
    premiumFare: number;
    premiumAvailable: boolean;
  };
  assert.equal(routeQuote.premiumAvailable, true);
  assert.equal(
    routeQuote.premiumFare,
    Math.round(routeQuote.standardFare * 150) / 100,
  );

  const premiumCreatedResponse = await fetch(`${baseUrl}/api/rides`, {
    ...json({
      pickup: "12 Collett Parade, Parramatta, Sydney, New South Wales, 2150",
      destination:
        "3 Sydney Street, Gateshead, Newcastle, New South Wales, 2290",
      distance: 1,
      duration: "1 min",
      fare: 1,
      rideTier: "premium",
      pickupLocation: {
        locationType: "passenger_pickup",
        address:
          "12 Collett Parade, Parramatta, Sydney, New South Wales, 2150",
        latitude: -33.805638041257,
        longitude: 151.02336643777,
        jurisdictionCode: "NSW",
        source: "geocoded",
      },
      destinationLocation: {
        locationType: "ride_destination",
        address:
          "3 Sydney Street, Gateshead, Newcastle, New South Wales, 2290",
        latitude: -32.981235996346,
        longitude: 151.691682316219,
        jurisdictionCode: "NSW",
        source: "geocoded",
      },
    }),
    headers: {
      "content-type": "application/json",
      ...testAuth("phase4-premium-customer").headers,
    },
  });
  assert.equal(premiumCreatedResponse.status, 201);
  const premiumCreated = (await premiumCreatedResponse.json()) as {
    id: string;
    rideTier: string;
    fare: number;
    distance: number;
  };
  createdRideIds.push(premiumCreated.id);
  assert.equal(premiumCreated.rideTier, "premium");
  assert.equal(premiumCreated.fare, routeQuote.premiumFare);
  assert.ok(premiumCreated.distance > 100);
});
test("reserved parcel acceptance populates the courier assignment, stays idempotent and excludes competitors", async () => {
  const owner = 'workflow-reserved-parcel';
  const driverId = await provisionDriverFixture(owner, ['parcel']);
  await provisionDriverFixture('workflow-parcel-competitor', ['parcel']);
  const customerId = testUserId('workflow-parcel-customer');
  const id = await createTrackingOrderFixture({label:'reserved-accept',customerId,driverId,status:'pending'});
  const paymentId = `workflow-parcel-payment-${runId}`;
  createdPaymentAttemptIds.push(paymentId);
  await db.insert(marketplacePaymentAttempts).values({id:paymentId,resourceType:'order',resourceId:id,customerId,amountCents:1720,currency:'aud',idempotencyKey:paymentId,status:'paid',stripeMode:'test',captureStatus:'succeeded'});
  await db.update(marketplaceOrders).set({driver:null,paymentId}).where(eq(marketplaceOrders.id,id));
  const decide = (who:string) => request<any>(`/api/requests/${id}/decision`,{...patchJson({decision:'accept'}),...testAuth(who,'driver')});
  const first = await decide(owner);
  assert.equal(first.driver?.id,driverId);
  const second = await decide(owner);
  assert.equal(second.driver?.id,driverId);
  const competing = await fetch(`${baseUrl}/api/requests/${id}/decision`,{...patchJson({decision:'accept'}),headers:{'content-type':'application/json',...testAuth('workflow-parcel-competitor','driver').headers}});
  assert.equal(competing.status,409);
  for(const status of ['picked_up','in_transit','delivered']) {
    const result=await request<any>(`/api/orders/${id}/status`,{...patchJson({status}),...testAuth(owner,'driver')});
    assert.equal(result.status,status);
  }
});

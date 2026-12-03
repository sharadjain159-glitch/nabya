import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { eq, inArray } from "drizzle-orm";
import app from "../src/app";
import {
  db,
  marketplaceAcquisitionLeadActivities,
  marketplaceAcquisitionLeads,
  marketplaceDriverAccounts,
  marketplaceDriverProfiles,
  marketplaceOnboardingReviews,
  pool,
} from "@workspace/db";

const runId = randomUUID().replaceAll("-", "");
const userIds = {
  parcel: `onboarding-path-${runId}-parcel`,
  rides: `onboarding-path-${runId}-rides`,
  mismatch: `onboarding-path-${runId}-mismatch`,
  sandbox: `onboarding-path-${runId}-sandbox`,
  intruder: `onboarding-path-${runId}-intruder`,
  admin: `onboarding-path-${runId}-admin`,
  gate: `onboarding-path-${runId}-gate`,
  stranger: `onboarding-path-${runId}-stranger`,
};
const leadIds: string[] = [];
const driverIds: string[] = [];
let server: Server;
let baseUrl = "";

function auth(userId: string, role: "customer" | "driver" | "provider" | "admin" = "customer") {
  return {
    "x-test-user-id": userId,
    "x-test-role": role,
    "content-type": "application/json",
  };
}

function profileInput(services: string[]) {
  return {
    name: `Onboarding path ${runId}`,
    serviceArea: "Sydney metro",
    contactEmail: `${runId}@example.test`,
    contactPhone: "0400000000",
    vehicle: "Test vehicle",
    registration: `PATH${runId.slice(0, 6)}`,
    services,
    available: true,
    transportRequirementsAcknowledged: true,
  };
}

async function response(path: string, options: RequestInit = {}) {
  const result = await fetch(`${baseUrl}${path}`, options);
  const body = await result.json();
  return { status: result.status, body };
}

before(async () => {
  server = createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (leadIds.length) {
    await db
      .delete(marketplaceAcquisitionLeadActivities)
      .where(inArray(marketplaceAcquisitionLeadActivities.leadId, leadIds));
    await db
      .delete(marketplaceAcquisitionLeads)
      .where(inArray(marketplaceAcquisitionLeads.id, leadIds));
  }
  if (driverIds.length) {
    await db
      .delete(marketplaceOnboardingReviews)
      .where(inArray(marketplaceOnboardingReviews.subjectId, driverIds));
    await db
      .delete(marketplaceDriverAccounts)
      .where(inArray(marketplaceDriverAccounts.driverId, driverIds));
    await db
      .delete(marketplaceDriverProfiles)
      .where(inArray(marketplaceDriverProfiles.driverId, driverIds));
  }
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await pool.end();
});

test("only an admin-approved driver application permits profile registration", async () => {
  const path = "/api/driver/profile";
  const input = JSON.stringify(profileInput(["parcel"]));
  const register = (userId: string, role: "customer" | "driver" | "provider" | "admin" = "customer") =>
    response(path, { method: "POST", headers: auth(userId, role), body: input });
  assert.equal((await register(userIds.stranger)).status, 403);
  assert.equal((await register(userIds.stranger, "driver")).status, 403);

  const leadId = `lead-${runId}-gate`;
  leadIds.push(leadId);
  await db.insert(marketplaceAcquisitionLeads).values({
    id: leadId, category: "parcel", stage: "application_started",
    source: "test_fixture", businessName: "Invited parcel applicant",
    email: `${runId}-gate@example.test`, normalizedName: `${runId}-gate`,
    normalizedEmail: `${runId}-gate@example.test`, linkedClerkUserId: userIds.gate,
  });
  assert.equal((await register(userIds.gate)).status, 403);
  const approvalPath = `/api/admin/acquisition/leads/${leadId}/driver-eligibility`;
  const setApproval = (approved: boolean, role: "customer" | "admin") =>
    response(approvalPath, {
      method: "PATCH", headers: auth(role === "admin" ? userIds.admin : userIds.gate, role),
      body: JSON.stringify({ approved }),
    });
  assert.equal((await setApproval(true, "customer")).status, 404);
  assert.equal((await register(userIds.gate)).status, 403);
  assert.equal((await setApproval(true, "admin")).status, 200);
  assert.equal((await register(userIds.gate, "provider")).status, 403);
  const providerAttempt = await response("/api/provider/profile", {
    method: "POST", headers: auth(userIds.gate),
    body: JSON.stringify({
      name: "Parcel provider", kind: "parcel", serviceArea: "Sydney metro",
      contactEmail: `${runId}-gate@example.test`, contactPhone: "0400000000",
      isOpen: false, services: ["Parcel delivery"],
      offerings: [{ name: "Parcel delivery", description: "Local parcels", category: "parcel", price: 17 }],
    }),
  });
  assert.equal(providerAttempt.status, 409, JSON.stringify(providerAttempt.body));
  assert.equal((await setApproval(false, "admin")).status, 200);
  assert.equal((await register(userIds.gate)).status, 403);
  assert.equal((await setApproval(true, "admin")).status, 200);

  const progress = await response("/api/acquisition/me", { headers: auth(userIds.gate) });
  assert.equal(progress.body.operationalOnboardingPath, "/driver");
  const created = await register(userIds.gate);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  driverIds.push(created.body.driverId);
  assert.equal((await setApproval(false, "admin")).status, 409);
});

test("verified parcel courier submission safely reconciles its owned rides lead", async () => {
  const leadId = `lead-${runId}-parcel`;
  leadIds.push(leadId);
  await db.insert(marketplaceAcquisitionLeads).values({
    id: leadId,
    category: "rides",
    stage: "application_started",
    driverEligibilityApprovedAt: new Date(),
    source: "test_fixture",
    businessName: "Parcel courier applicant",
    email: `${runId}-parcel@example.test`,
    normalizedName: `${runId}-parcel`,
    normalizedEmail: `${runId}-parcel@example.test`,
    linkedClerkUserId: userIds.parcel,
  });

  const created = await response("/api/driver/profile", {
    method: "POST",
    headers: auth(userIds.parcel),
    body: JSON.stringify(profileInput(["parcel"])),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  driverIds.push(created.body.driverId);

  const [lead] = await db
    .select()
    .from(marketplaceAcquisitionLeads)
    .where(eq(marketplaceAcquisitionLeads.id, leadId));
  assert.equal(lead.category, "parcel");
  assert.equal(lead.stage, "information_submitted");
  assert.equal(lead.linkedDriverId, created.body.driverId);

  const activities = await db
    .select()
    .from(marketplaceAcquisitionLeadActivities)
    .where(eq(marketplaceAcquisitionLeadActivities.leadId, leadId));
  const reconciliation = activities.find(
    ({ activityType }) => activityType === "category_reconciled",
  );
  assert.ok(reconciliation);
  assert.deepEqual(reconciliation.details, {
    previousCategory: "rides",
    category: "parcel",
    profileId: created.body.driverId,
    source: "verified_owner_profile_submission",
  });

  const progress = await response("/api/acquisition/me", {
    headers: auth(userIds.parcel),
  });
  assert.equal(progress.status, 200);
  assert.equal(progress.body.operationalOnboardingPath, "/driver");
  assert.equal(progress.body.operationalOnboardingState, "linked");
});

test("rides-driver onboarding remains an independent legitimate path", async () => {
  const leadId = `lead-${runId}-rides`;
  leadIds.push(leadId);
  await db.insert(marketplaceAcquisitionLeads).values({
    id: leadId, category: "rides", stage: "application_started",
    source: "test_fixture", businessName: "Rides driver applicant",
    normalizedName: `${runId}-rides`, linkedClerkUserId: userIds.rides,
    driverEligibilityApprovedAt: new Date(),
  });
  const created = await response("/api/driver/profile", {
    method: "POST",
    headers: auth(userIds.rides),
    body: JSON.stringify(profileInput(["rides"])),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  driverIds.push(created.body.driverId);

  const [lead] = await db
    .select()
    .from(marketplaceAcquisitionLeads)
    .where(eq(marketplaceAcquisitionLeads.linkedClerkUserId, userIds.rides));
  assert.equal(lead.category, "rides");
  assert.equal(lead.linkedDriverId, created.body.driverId);
  assert.equal(lead.id, leadId);
});

test("category mismatch is visible and cannot be approved", async () => {
  const driverId = `driver-${runId}-mismatch`;
  const leadId = `lead-${runId}-mismatch`;
  driverIds.push(driverId);
  leadIds.push(leadId);
  await db.insert(marketplaceDriverProfiles).values({
    driverId,
    ...profileInput(["parcel"]),
    status: "pending_review",
  });
  await db.insert(marketplaceDriverAccounts).values({
    clerkUserId: userIds.mismatch,
    driverId,
    status: "active",
    stripeAccountId: `acct_test_${runId}`,
    stripeAccountStatus: "active",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
  });
  await db.insert(marketplaceAcquisitionLeads).values({
    id: leadId,
    category: "rides",
    stage: "under_review",
    source: "test_fixture",
    businessName: "Mismatched applicant",
    normalizedName: `${runId}-mismatch`,
    linkedClerkUserId: userIds.mismatch,
    linkedDriverId: driverId,
  });

  const pending = await response("/api/admin/driver-profiles", {
    headers: auth(userIds.admin, "admin"),
  });
  assert.equal(pending.status, 200);
  const profile = pending.body.find(
    (candidate: { driverId: string }) => candidate.driverId === driverId,
  );
  assert.ok(profile);
  assert.equal(profile.approvalReady, false);
  assert.ok(
    profile.approvalBlockers.includes("acquisition_category_service_mismatch"),
  );

  const checklist = [
    "identity_verified",
    "driver_licence_verified",
    "vehicle_registration_verified",
    "transport_requirements_verified",
    "courier_insurance_verified",
    "dangerous_goods_controls_verified",
  ];
  const approval = await response(
    `/api/admin/driver-profiles/${driverId}/decision`,
    {
      method: "PATCH",
      headers: auth(userIds.admin, "admin"),
      body: JSON.stringify({
        decision: "approve",
        reason: "All supplied test evidence was reviewed.",
        checklist,
        evidenceReferences: checklist.map((check) => ({
          check,
          reference: `TEST-${check}`,
          jurisdiction: "NSW",
          expiresAt: "2035-12-31",
        })),
      }),
    },
  );
  assert.equal(approval.status, 409);
  const [unchanged] = await db
    .select()
    .from(marketplaceDriverProfiles)
    .where(eq(marketplaceDriverProfiles.driverId, driverId));
  assert.equal(unchanged.status, "pending_review");
});

test("NABYA Test Courier uses only the audited non-production sandbox approval path", async () => {
  const driverId = `driver-${runId}-sandbox`;
  const leadId = `lead-${runId}-sandbox`;
  driverIds.push(driverId);
  leadIds.push(leadId);
  await db.insert(marketplaceDriverProfiles).values({
    driverId,
    ...profileInput(["parcel"]),
    name: "NABYA Test Courier",
    status: "pending_review",
  });
  await db.insert(marketplaceDriverAccounts).values({
    clerkUserId: userIds.sandbox,
    driverId,
    status: "active",
    stripeAccountId: `acct_test_${runId}_sandbox`,
    stripeAccountStatus: "active",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
  });
  await db.insert(marketplaceAcquisitionLeads).values({
    id: leadId,
    category: "parcel",
    stage: "information_submitted",
    source: "TEST/SANDBOX regression fixture",
    businessName: "NABYA Test Courier",
    normalizedName: `nabya test courier ${runId}`,
    linkedClerkUserId: userIds.sandbox,
    linkedDriverId: driverId,
  });

  const listed = await response("/api/admin/driver-profiles", {
    headers: auth(userIds.admin, "admin"),
  });
  const listedProfile = listed.body.find(
    (candidate: { driverId: string }) => candidate.driverId === driverId,
  );
  assert.equal(listedProfile?.sandboxTestApprovalEligible, true);
  assert.equal(listedProfile?.approvalReady, false);
  assert.deepEqual(listedProfile?.approvalBlockers, [
    "acquisition_stage_not_under_review",
  ]);

  const prematureApproval = await response(
    `/api/admin/test-demo/driver-profiles/${driverId}/approve`,
    {
      method: "PATCH",
      headers: auth(userIds.admin, "admin"),
      body: JSON.stringify({
        confirmation: "APPROVE TEST/SANDBOX COURIER",
      }),
    },
  );
  assert.equal(prematureApproval.status, 409);
  const [stillPending] = await db
    .select()
    .from(marketplaceDriverProfiles)
    .where(eq(marketplaceDriverProfiles.driverId, driverId));
  assert.equal(stillPending.status, "pending_review");

  const ordinaryAttempt = await response(
    `/api/admin/test-demo/driver-profiles/${driverIds[0]}/approve`,
    {
      method: "PATCH",
      headers: auth(userIds.admin, "admin"),
      body: JSON.stringify({
        confirmation: "APPROVE TEST/SANDBOX COURIER",
      }),
    },
  );
  assert.equal(ordinaryAttempt.status, 409);

  const nonAdminAttempt = await response(
    `/api/admin/test-demo/driver-profiles/${driverId}/approve`,
    {
      method: "PATCH",
      headers: auth(userIds.intruder),
      body: JSON.stringify({
        confirmation: "APPROVE TEST/SANDBOX COURIER",
      }),
    },
  );
  assert.equal(nonAdminAttempt.status, 404);

  const previousIsolation = process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION;
  process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION = "true";
  try {
    const productionAttempt = await response(
      `/api/admin/test-demo/driver-profiles/${driverId}/approve`,
      {
        method: "PATCH",
        headers: auth(userIds.admin, "admin"),
        body: JSON.stringify({
          confirmation: "APPROVE TEST/SANDBOX COURIER",
        }),
      },
    );
    assert.equal(productionAttempt.status, 404);
  } finally {
    if (previousIsolation === undefined) {
      delete process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION;
    } else {
      process.env.MARKETPLACE_TEST_PRODUCTION_ISOLATION = previousIsolation;
    }
  }

  const reviewTransition = await response(
    `/api/admin/acquisition/leads/${leadId}/stage`,
    {
      method: "PATCH",
      headers: auth(userIds.admin, "admin"),
      body: JSON.stringify({ stage: "under_review" }),
    },
  );
  assert.equal(reviewTransition.status, 200, JSON.stringify(reviewTransition.body));
  assert.equal(reviewTransition.body.stage, "under_review");
  const [reviewActivity] = await db
    .select()
    .from(marketplaceAcquisitionLeadActivities)
    .where(eq(marketplaceAcquisitionLeadActivities.leadId, leadId));
  assert.equal(reviewActivity?.activityType, "stage_changed");
  assert.equal(reviewActivity?.previousStage, "information_submitted");
  assert.equal(reviewActivity?.stage, "under_review");
  assert.equal(reviewActivity?.actorType, "admin");

  const approved = await response(
    `/api/admin/test-demo/driver-profiles/${driverId}/approve`,
    {
      method: "PATCH",
      headers: auth(userIds.admin, "admin"),
      body: JSON.stringify({
        confirmation: "APPROVE TEST/SANDBOX COURIER",
      }),
    },
  );
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.status, "active");

  const [[review], [lead], activities] = await Promise.all([
    db
      .select()
      .from(marketplaceOnboardingReviews)
      .where(eq(marketplaceOnboardingReviews.subjectId, driverId)),
    db
      .select()
      .from(marketplaceAcquisitionLeads)
      .where(eq(marketplaceAcquisitionLeads.id, leadId)),
    db
      .select()
      .from(marketplaceAcquisitionLeadActivities)
      .where(eq(marketplaceAcquisitionLeadActivities.leadId, leadId)),
  ]);
  assert.equal(
    review?.reason,
    "[TEST/SANDBOX APPROVAL — NO EXTERNAL COMPLIANCE EVIDENCE CLAIMED] Sandbox functional testing — no real-world compliance approval",
  );
  assert.deepEqual(review?.checklist, ["sandbox_test_courier_only"]);
  assert.deepEqual(review?.evidenceReferences, []);
  assert.equal(lead?.stage, "active");
  assert.ok(
    activities.some(
      ({ previousStage, stage }) =>
        previousStage === "information_submitted" && stage === "under_review",
    ),
  );
  assert.ok(
    activities.some(
      ({ previousStage, stage, details }) =>
        previousStage === "under_review" &&
        stage === "active" &&
        (details as { sandboxTestApproval?: boolean })?.sandboxTestApproval ===
        true,
    ),
  );

  const repeatedApproval = await response(
    `/api/admin/test-demo/driver-profiles/${driverId}/approve`,
    {
      method: "PATCH",
      headers: auth(userIds.admin, "admin"),
      body: JSON.stringify({
        confirmation: "APPROVE TEST/SANDBOX COURIER",
      }),
    },
  );
  assert.equal(repeatedApproval.status, 409);
  assert.equal(
    repeatedApproval.body.error,
    "TEST/SANDBOX courier profile has already been decided",
  );
});

test("another authenticated user cannot reconcile or edit an owned courier", async () => {
  const target = driverIds[0];
  assert.ok(target);
  const attempted = await response("/api/driver/profile", {
    method: "PATCH",
    headers: auth(userIds.intruder),
    body: JSON.stringify(profileInput(["rides"])),
  });
  assert.equal(attempted.status, 404);

  const stripeAttempt = await response("/api/stripe/connect/account-link", {
    method: "POST",
    headers: auth(userIds.intruder),
    body: "{}",
  });
  assert.equal(stripeAttempt.status, 403);
  assert.equal(stripeAttempt.body.code, "ownership_required");
});
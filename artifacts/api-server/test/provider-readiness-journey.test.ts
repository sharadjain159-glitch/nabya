import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { eq, like } from "drizzle-orm";
import {
  db,
  pool,
  financialLockPool,
  marketplaceProviderProfiles as profiles,
  marketplaceProviderAccounts as accounts,
  marketplaceAcquisitionLeads as leads,
  marketplaceOnboardingReviews as reviews,
  marketplaceProviderCoverage as coverage,
  marketplaceDriverProfiles as drivers,
  marketplaceDriverAccounts as driverAccounts,
  marketplaceOrders as orders,
  marketplacePaymentAttempts as attempts,
  marketplaceTransactionLocations as locations,
  marketplaceDeliveryEngagements as engagements,
  marketplaceCompletionConfirmations as completions,
} from "@workspace/db";
import app from "../src/app";
const run = `ready-${randomUUID().slice(0, 8)}`,
  owner = `${run}-owner`,
  customer = `${run}-customer`,
  courier = `${run}-courier`;
let server: Server, base: string;
const oldFetch = globalThis.fetch,
  oldFlag = process.env.NABYA_PILOT_COVERAGE_ENFORCED;
const area = {
  postcodes: ["2000"],
  jurisdictions: ["NSW"],
  polygon: [
    [151, -34],
    [152, -34],
    [152, -33],
    [151, -33],
    [151, -34],
  ],
  expiresAt: "2099-01-01T00:00:00Z",
};
async function request(
  path: string,
  method = "GET",
  body?: unknown,
  user = owner,
  role = "customer",
) {
  const response = await fetch(base + "/api" + path, {
    method,
    headers: {
      "content-type": "application/json",
      "x-test-user-id": user,
      "x-test-role": role,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  assert.ok(response.headers.get("content-type")?.includes("json"), text);
  return { status: response.status, body: JSON.parse(text) as any };
}
before(async () => {
  process.env.NABYA_PILOT_COVERAGE_ENFORCED = "true";
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.includes("geocode.arcgis.com")) {
      const q = new URL(url).searchParams.get("SingleLine")!;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              address: q,
              score: 100,
              location: { x: q.includes("Outside") ? 153 : 151.5, y: -33.5 },
              attributes: {
                RegionAbbr: "NSW",
                Postal: "2000",
                Addr_type: "PointAddress",
                StAddr: "1 Fixture Street",
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (!url.startsWith(base ?? "http://127.0.0.1:"))
      throw Error("External traffic forbidden in provider journey fixture");
    return oldFetch(input, init);
  }) as typeof fetch;
  await db
    .insert(profiles)
    .values({
      providerId: run,
      name: "Synthetic Laundry",
      kind: "laundry",
      serviceArea: "Synthetic Sydney area",
      contactEmail: "fixture@example.invalid",
      contactPhone: "0400000000",
      services: ["Wash & Fold"],
      offerings: [{ name: "Wash & Fold", price: 10 }],
      status: "pending_review",
    });
  await db
    .insert(accounts)
    .values({
      providerId: run,
      clerkUserId: owner,
      status: "active",
      stripeAccountId: "acct_fixture",
      stripeAccountStatus: "active",
      stripeChargesEnabled: true,
      stripePayoutsEnabled: true,
      stripeDetailsSubmitted: true,
    });
  await db
    .insert(leads)
    .values({
      id: `${run}-lead`,
      category: "laundry",
      source: "synthetic_journey",
      stage: "under_review",
      businessName: "Synthetic Laundry",
      normalizedName: run,
      linkedClerkUserId: owner,
      linkedProviderId: run,
    });
  await db
    .insert(drivers)
    .values({
      driverId: courier,
      name: "Synthetic courier",
      serviceArea: "Sydney",
      contactEmail: "courier@example.invalid",
      contactPhone: "0400000000",
      vehicle: "Test van",
      registration: "TEST",
      services: ["laundry"],
      available: true,
      status: "active",
      transportRequirementsAcknowledged: true,
    });
  await db
    .insert(driverAccounts)
    .values({
      driverId: courier,
      clerkUserId: courier,
      status: "active",
      stripeAccountId: "acct_courier_fixture",
      stripeAccountStatus: "active",
      stripeChargesEnabled: true,
      stripePayoutsEnabled: true,
      stripeDetailsSubmitted: true,
    });
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  base = `http://127.0.0.1:${address.port}`;
});
after(async () => {
  globalThis.fetch = oldFetch;
  if (oldFlag === undefined) delete process.env.NABYA_PILOT_COVERAGE_ENFORCED;
  else process.env.NABYA_PILOT_COVERAGE_ENFORCED = oldFlag;
  await new Promise<void>((r) => server.close(() => r()));
  await db.delete(completions).where(eq(completions.customerId, customer));
  if (orderId)
    await db.delete(locations).where(eq(locations.resourceId, orderId));
  await db.delete(engagements).where(eq(engagements.driverId, courier));
  await db.delete(attempts).where(eq(attempts.customerId, customer));
  await db.delete(orders).where(eq(orders.customerId, customer));
  await db.delete(coverage).where(eq(coverage.providerId, run));
  await db.delete(reviews).where(eq(reviews.subjectId, run));
  await db.delete(leads).where(like(leads.id, `${run}%`));
  await db.delete(accounts).where(eq(accounts.providerId, run));
  await db.delete(profiles).where(eq(profiles.providerId, run));
  await db.delete(driverAccounts).where(eq(driverAccounts.driverId, courier));
  await db.delete(drivers).where(eq(drivers.driverId, courier));
  await financialLockPool.end();
  await pool.end();
});
let orderId: string;
test("provider approval, saved coverage and the complete single-courier zero-delivery Laundry journey", async () => {
  const checks = [
    "business_identity_verified",
    "contact_verified",
    "service_area_verified",
    "offerings_verified",
    "laundry_premises_safety_verified",
    "laundry_custody_policy_verified",
  ];
  assert.equal(
    (await request(`/admin/provider-profiles/${run}/coverage`, "PUT", area))
      .status,
    404,
  );
  assert.equal(
    (
      await request(
        `/admin/provider-profiles/${run}/coverage`,
        "PUT",
        area,
        `${run}-admin`,
        "admin",
      )
    ).status,
    409,
  );
  const approved = await request(
    `/admin/provider-profiles/${run}/decision`,
    "PATCH",
    {
      decision: "approve",
      reason: "Synthetic local test evidence only",
      checklist: checks,
      evidenceReferences: checks.map((check) => ({
        check,
        reference: `synthetic:${run}:${check}`,
        expiresAt: "2099-01-01",
      })),
    },
    `${run}-admin`,
    "admin",
  );
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(
    (
      await request(
        `/admin/provider-profiles/${run}/coverage`,
        "PUT",
        {
          ...area,
          polygon: [
            [151, -34],
            [152, -34],
            [152, -33],
            [151, -33],
          ],
        },
        `${run}-admin`,
        "admin",
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await request(
        `/admin/provider-profiles/${run}/coverage`,
        "PUT",
        { ...area, expiresAt: "2000-01-01T00:00:00Z" },
        `${run}-admin`,
        "admin",
      )
    ).status,
    400,
  );
  const unavailable = await request("/bootstrap", "GET", undefined, customer);
  assert.equal(
    unavailable.body.marketplaceProviders.find((p: any) => p.id === run)
      .bookingAvailable,
    false,
  );
  const configured = await request(
    `/admin/provider-profiles/${run}/coverage`,
    "PUT",
    area,
    `${run}-admin`,
    "admin",
  );
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  const available = await request("/bootstrap", "GET", undefined, customer);
  assert.equal(
    available.body.marketplaceProviders.find((p: any) => p.id === run)
      .bookingAvailable,
    true,
  );
  const payload = {
    kind: "laundry",
    providerId: run,
    providerName: "Synthetic Laundry",
    items: [
      {
        id: `${run}-offering-1`,
        name: "Wash & Fold",
        price: 0.01,
        quantity: 1,
      },
    ],
    address: "1 Fixture Street NSW 2000",
    pickupAddress: "1 Fixture Street NSW 2000",
    deliveryAddress: "2 Fixture Street NSW 2000",
    deliveryFee: 0,
    locations: [
      { locationType: "customer_pickup", address: "1 Fixture Street NSW 2000" },
      { locationType: "provider_return", address: "2 Fixture Street NSW 2000" },
    ],
  };
  const outside = await request(
    "/orders",
    "POST",
    {
      ...payload,
      deliveryAddress: "Outside Street NSW 2000",
      locations: [
        payload.locations[0],
        { locationType: "provider_return", address: "Outside Street NSW 2000" },
      ],
    },
    customer,
  );
  assert.equal(outside.status, 409);
  const created = await request("/orders", "POST", payload, customer);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  orderId = created.body.id;
  assert.equal(created.body.total, 10);
  assert.equal(created.body.deliveryFee, 0);
  // Captured TEST payment fixture; this journey isolates readiness/fulfilment from external Stripe.
  await db
    .insert(attempts)
    .values({
      id: `${run}-pay`,
      resourceType: "order",
      resourceId: orderId,
      customerId: customer,
      amountCents: 1220,
      currency: "aud",
      idempotencyKey: run,
      stripeMode: "test",
      status: "paid",
      captureStatus: "succeeded",
    });
  await db
    .update(orders)
    .set({ paymentId: `${run}-pay`, paymentStatus: "paid", status: "pending" })
    .where(eq(orders.id, orderId));
  assert.equal(
    (
      await request(
        `/requests/${orderId}/decision`,
        "PATCH",
        { decision: "accept" },
        `${run}-unapproved`,
        "driver",
      )
    ).status,
    404,
  );
  await db
    .insert(leads)
    .values({
      id: `${run}-courier-lead`,
      category: "laundry",
      source: "synthetic_journey",
      stage: "active",
      businessName: "Synthetic courier",
      normalizedName: courier,
      linkedClerkUserId: courier,
      linkedDriverId: courier,
    });
  assert.equal(
    (
      await request(
        `/orders/${orderId}/status`,
        "PATCH",
        { status: "preparing" },
        courier,
        "driver",
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await request(
        `/requests/${orderId}/decision`,
        "PATCH",
        { decision: "accept" },
        owner,
        "provider",
      )
    ).status,
    200,
  );
  for (const [status, user, role] of [
    ["pickup_ready", owner, "provider"],
    ["picked_up", courier, "driver"],
    ["at_provider", courier, "driver"],
    ["preparing", owner, "provider"],
    ["ready", owner, "provider"],
    ["return_picked_up", courier, "driver"],
    ["returning", courier, "driver"],
    ["delivered", courier, "driver"],
  ]) {
    if (status === "picked_up")
      assert.equal(
        (
          await request(
            `/requests/${orderId}/decision`,
            "PATCH",
            { decision: "accept" },
            courier,
            "driver",
          )
        ).status,
        200,
      );
    const moved = await request(
      `/orders/${orderId}/status`,
      "PATCH",
      { status },
      user,
      role,
    );
    assert.equal(moved.status, 200, JSON.stringify({ status, ...moved }));
  }
  assert.equal(
    (
      await request(
        `/orders/${orderId}/confirm-completion`,
        "POST",
        {},
        customer,
      )
    ).status,
    200,
  );
  const receipt = await request(
    `/orders/${orderId}/receipt`,
    "GET",
    undefined,
    customer,
  );
  assert.equal(receipt.status, 200);
  assert.equal(receipt.body.intermediary.email, "nabyaaustralia@gmail.com");
  const [completed] = await db
    .select()
    .from(orders)
    .where(eq(orders.id, orderId));
  assert.equal(completed.status, "completed");
  assert.equal(completed.driverId, courier);
  assert.equal(Number(completed.driverEarnings), 0);
  const hidden = await request(
    `/orders/${orderId}/receipt`,
    "GET",
    undefined,
    "other-customer",
  );
  assert.equal(hidden.status, 404);
});
test("profile changes invalidate the saved booking coverage; disabling coverage appends history", async () => {
  await db
    .update(profiles)
    .set({ updatedAt: new Date(Date.now() + 1000) })
    .where(eq(profiles.providerId, run));
  const stale = await request(
    "/admin/provider-readiness",
    "GET",
    undefined,
    `${run}-admin`,
    "admin",
  );
  assert.equal(
    stale.body.find((p: any) => p.providerId === run).bookingReady,
    false,
  );
  const hidden = await request("/bootstrap", "GET", undefined, customer);
  assert.equal(
    hidden.body.marketplaceProviders.find((p: any) => p.id === run)
      .bookingAvailable,
    false,
  );
  const disabled = await request(
    `/admin/provider-profiles/${run}/coverage`,
    "PUT",
    { enabled: false },
    `${run}-admin`,
    "admin",
  );
  assert.equal(disabled.status, 200);
  const history = await db
    .select()
    .from(coverage)
    .where(eq(coverage.providerId, run));
  assert.equal(history.length, 2);
  assert.equal(history.filter((r) => r.coverage === null).length, 1);
});

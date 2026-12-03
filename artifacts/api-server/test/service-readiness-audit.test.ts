import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { eq, like } from "drizzle-orm";
import {
  db,
  pool,
  financialLockPool,
  marketplaceProviderProfiles as providers,
  marketplaceProviderAccounts as accounts,
  marketplaceAcquisitionLeads as leads,
  marketplaceDriverProfiles as drivers,
  marketplaceDriverAccounts as driverAccounts,
  marketplaceServiceRestrictions as restrictions,
} from "@workspace/db";
import app from "../src/app";
const run = `audit-${randomUUID().slice(0, 8)}`;
const kinds = [
  "food",
  "pharmacy",
  "grocery",
  "parcel",
  "laundry",
  "trades",
  "shopping",
] as const;
let server: Server, base: string;
async function request(path: string, role = "admin", user = `${run}-${role}`) {
  const r = await fetch(base + "/api" + path, {
    headers: { "x-test-user-id": user, "x-test-role": role },
  });
  return { status: r.status, body: (await r.json()) as any };
}
function listed(bootstrap: any, id: string) {
  return [
    ...bootstrap.restaurants,
    ...bootstrap.pharmacies,
    ...bootstrap.marketplaceProviders,
  ].some((p) => p.id === id);
}
before(async () => {
  for (const kind of kinds) {
    const id = `${run}-${kind}`,
      user = `${id}-owner`;
    await db
      .insert(providers)
      .values({
        providerId: id,
        name: `Synthetic ${kind}`,
        kind,
        serviceArea: "Sydney fixture",
        contactEmail: "fixture@example.invalid",
        contactPhone: "0400000000",
        services: [kind === "trades" ? "Plumber" : kind],
        offerings: [
          {
            name:
              kind === "parcel"
                ? "Small parcel transport"
                : "Synthetic offering",
            price: 10,
            category: kind === "trades" ? "Plumber" : kind,
          },
        ],
        professionalCategory: kind === "trades" ? "Plumber" : null,
        pharmacyComplianceAcknowledged: kind === "pharmacy",
        status: "active",
        isOpen: true,
      });
    await db
      .insert(accounts)
      .values({
        providerId: id,
        clerkUserId: user,
        status: "active",
        stripeAccountId: `acct_${id}`,
        stripeAccountStatus: "active",
        stripeChargesEnabled: true,
        stripePayoutsEnabled: true,
        stripeDetailsSubmitted: true,
      });
    await db
      .insert(leads)
      .values({
        id: `${id}-lead`,
        category: kind,
        source: "synthetic_readiness_audit",
        stage: "active",
        businessName: id,
        normalizedName: id,
        linkedProviderId: id,
        linkedClerkUserId: user,
      });
  }
  const id = `${run}-courier`;
  await db
    .insert(drivers)
    .values({
      driverId: id,
      name: "Synthetic all-service courier",
      serviceArea: "Sydney fixture",
      contactEmail: "fixture@example.invalid",
      contactPhone: "0400000000",
      vehicle: "Fixture van",
      registration: "TEST",
      services: [
        "food",
        "pharmacy",
        "grocery",
        "parcel",
        "laundry",
        "shopping",
        "rides",
      ],
      status: "active",
      available: true,
      transportRequirementsAcknowledged: true,
    });
  await db
    .insert(driverAccounts)
    .values({
      driverId: id,
      clerkUserId: id,
      status: "active",
      stripeAccountId: `acct_${id}`,
      stripeAccountStatus: "active",
      stripeChargesEnabled: true,
      stripePayoutsEnabled: true,
      stripeDetailsSubmitted: true,
    });
  await db
    .insert(leads)
    .values({
      id: `${id}-lead`,
      category: "rides",
      source: "synthetic_readiness_audit",
      stage: "active",
      businessName: id,
      normalizedName: id,
      linkedDriverId: id,
      linkedClerkUserId: id,
    });
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  base = `http://127.0.0.1:${addr.port}`;
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await db.delete(restrictions).where(like(restrictions.id, `${run}%`));
  await db.delete(leads).where(like(leads.id, `${run}%`));
  await db
    .delete(driverAccounts)
    .where(like(driverAccounts.driverId, `${run}%`));
  await db.delete(drivers).where(like(drivers.driverId, `${run}%`));
  await db.delete(accounts).where(like(accounts.providerId, `${run}%`));
  await db.delete(providers).where(like(providers.providerId, `${run}%`));
  await financialLockPool.end();
  await pool.end();
});
for (const kind of kinds)
  test(`${kind} catalogue excludes ambiguous ownership and a conflicting courier account`, async () => {
    const id = `${run}-${kind}`;
    assert.equal(
      listed((await request("/bootstrap", "customer")).body, id),
      true,
    );
    await db
      .insert(leads)
      .values({
        id: `${id}-competing`,
        category: kind,
        source: "synthetic_readiness_audit",
        stage: "active",
        businessName: "Competing fixture",
        normalizedName: `${id}-competing`,
        linkedProviderId: id,
        linkedClerkUserId: `${id}-other`,
      });
    try {
      assert.equal(
        listed((await request("/bootstrap", "customer")).body, id),
        false,
        "A provider with ambiguous ownership cannot fulfil an order",
      );
    } finally {
      await db.delete(leads).where(eq(leads.id, `${id}-competing`));
    }
    await db
      .insert(driverAccounts)
      .values({
        driverId: `${id}-conflicting`,
        clerkUserId: `${id}-owner`,
        status: "active",
      });
    try {
      assert.equal(
        listed((await request("/bootstrap", "customer")).body, id),
        false,
        "A role conflict must not leave an unusable catalogue listing",
      );
    } finally {
      await db
        .delete(driverAccounts)
        .where(eq(driverAccounts.driverId, `${id}-conflicting`));
    }
  });
test("restricted provider service is unavailable in the catalogue and restored when lifted", async () => {
  const id = `${run}-grocery`,
    restrictionId = `${run}-restriction`;
  await db
    .insert(restrictions)
    .values({
      id: restrictionId,
      subjectType: "provider",
      subjectId: id,
      serviceType: "grocery",
      reason: "Synthetic hold",
      actorId: `${run}-admin`,
    });
  try {
    assert.equal(
      listed((await request("/bootstrap", "customer")).body, id),
      false,
    );
  } finally {
    await db.delete(restrictions).where(eq(restrictions.id, restrictionId));
  }
  assert.equal(
    listed((await request("/bootstrap", "customer")).body, id),
    true,
  );
});
test("courier access requires its active acquisition lead to match the account owner", async () => {
  const id = `${run}-courier`;
  await db
    .update(leads)
    .set({ linkedClerkUserId: `${id}-wrong-owner` })
    .where(eq(leads.id, `${id}-lead`));
  try {
    assert.equal(
      (await request("/orders?scope=driver", "driver", id)).status,
      403,
    );
  } finally {
    await db
      .update(leads)
      .set({ linkedClerkUserId: id })
      .where(eq(leads.id, `${id}-lead`));
  }
  assert.equal(
    (await request("/orders?scope=driver", "driver", id)).status,
    200,
  );
});
test("all-service readiness audit is admin-only and reports stored TEST setup without claiming launch approval", async () => {
  for (const role of ["customer", "provider", "driver"])
    assert.equal(
      (await request("/admin/service-readiness-audit", role)).status,
      404,
    );
  const anonymous = await fetch(base + "/api/admin/service-readiness-audit");
  assert.equal(anonymous.status, 401);
  const result = await request("/admin/service-readiness-audit");
  assert.equal(result.status, 200);
  assert.equal(result.body.mode, "test");
  assert.equal(result.body.productionVerified, false);
  assert.equal(result.body.services.length, 8);
  for (const kind of [...kinds, "rides"]) {
    const service = result.body.services.find((s: any) => s.service === kind);
    assert.ok(service, kind);
    assert.equal(service.configuredStatus, "draft");
    assert.equal(service.deliveryFee, kind === "rides" ? null : 0);
    assert.ok(
      service.issues.includes("Service has not been enabled by an admin."),
    );
    if (kind !== "trades") assert.equal(service.availableCouriers, 1);
    if (kind === "rides") assert.equal(service.providers.length, 0);
    else {
      const provider = service.providers.find(
        (p: any) => p.id === `${run}-${kind}`,
      );
      assert.ok(provider);
      assert.equal(provider.listedOfferings, 1);
      assert.equal(provider.payoutSetupReady, true);
      if (kind === "laundry") assert.equal(provider.bookable, false);
      else assert.equal(provider.bookable, true);
    }
  }
  const serialized = JSON.stringify(result.body);
  assert.ok(!serialized.includes("acct_"));
  assert.ok(!serialized.includes("-owner"));
  assert.ok(!serialized.includes("clerkUserId"));
});

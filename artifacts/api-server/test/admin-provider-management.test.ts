import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, after, test } from "node:test";
import { createServer, type Server } from "node:http";
import { eq, like } from "drizzle-orm";
import app from "../src/app";
import {
  db,
  pool,
  financialLockPool,
  marketplaceProviderProfiles as profiles,
  marketplaceProviderAccounts as accounts,
  marketplaceAcquisitionLeads as leads,
  marketplaceAcquisitionLeadActivities as activities,
} from "@workspace/db";
const run = "admin-mgr-" + randomUUID().slice(0, 8),
  id = run + "-food",
  owner = run + "-owner",
  leadId = run + "-lead";
let server: Server, base: string;
async function call(
  path: string,
  method = "GET",
  data?: unknown,
  role = "admin",
) {
  const r = await fetch(base + "/api" + path, {
    method,
    headers: {
      "x-test-user-id": run + "-" + role,
      "x-test-role": role,
      "content-type": "application/json",
    },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  return { status: r.status, body: (await r.json()) as any };
}
before(async () => {
  await db
    .insert(profiles)
    .values({
      providerId: id,
      name: run + " Kitchen",
      kind: "food",
      serviceArea: "Sydney",
      contactEmail: "admin-fixture@example.invalid",
      contactPhone: "0400000000",
      services: ["Meals"],
      offerings: [{ name: "Meal", price: 10 }],
      status: "pending_review",
    });
  await db
    .insert(accounts)
    .values({ providerId: id, clerkUserId: owner, status: "active" });
  await db
    .insert(leads)
    .values({
      id: leadId,
      category: "food",
      source: "isolated_admin_regression",
      stage: "information_submitted",
      businessName: run,
      normalizedName: run,
      linkedProviderId: id,
      linkedClerkUserId: owner,
    });
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const a = server.address();
  assert.ok(a && typeof a !== "string");
  base = `http://127.0.0.1:${a.port}`;
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await db.delete(activities).where(eq(activities.leadId, leadId));
  await db.delete(leads).where(eq(leads.id, leadId));
  await db.delete(accounts).where(eq(accounts.providerId, id));
  await db.delete(profiles).where(eq(profiles.providerId, id));
  await financialLockPool.end();
  await pool.end();
});
test("all-status provider directory is admin-only and shows precise activation requirements", async () => {
  assert.ok(
    [401, 403, 404].includes(
      (await call("/admin/providers", "GET", undefined, "customer")).status,
    ),
  );
  const r = await call("/admin/providers?q=" + encodeURIComponent(run));
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 1);
  const p = r.body.items[0];
  assert.equal(p.providerId, id);
  assert.equal(p.stage, "information_submitted");
  assert.equal(p.paymentSetup.ready, false);
  assert.ok(p.blockers.some((x: string) => /Stripe/i.test(x)));
  assert.ok(p.blockers.some((x: string) => /review/i.test(x)));
  assert.equal(p.approvalReady, false);
  assert.ok(!JSON.stringify(p).includes("stripeAccountId"));
});
test("start review synchronizes the owned profile and lead, and repeats without duplicate audit", async () => {
  const body = {
    action: "request_review",
    reason: "Synthetic admin start-review regression",
  };
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await call("/admin/providers/" + id + "/status", "PATCH", body)).status,
      200,
    );
  const [lead] = await db.select().from(leads).where(eq(leads.id, leadId));
  assert.equal(lead.stage, "under_review");
  const audit = await db
    .select()
    .from(activities)
    .where(eq(activities.leadId, leadId));
  assert.equal(
    audit.filter((a) => a.activityType === "profile_status_changed").length,
    1,
  );
  const r = await call("/admin/providers?q=" + run);
  assert.equal(
    r.body.items[0].approvalReady,
    false,
    "Starting review must not bypass Stripe readiness",
  );
});
test("suspension and re-review are atomic; activation cannot be forged through a status action", async () => {
  await db
    .update(profiles)
    .set({ status: "active" })
    .where(eq(profiles.providerId, id));
  await db.update(leads).set({ stage: "active" }).where(eq(leads.id, leadId));
  const body = {
    action: "suspend",
    reason: "Synthetic admin suspension regression",
  };
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await call("/admin/providers/" + id + "/status", "PATCH", body)).status,
      200,
    );
  assert.equal(
    (await db.select().from(profiles).where(eq(profiles.providerId, id)))[0]
      .status,
    "suspended",
  );
  assert.equal(
    (await db.select().from(leads).where(eq(leads.id, leadId)))[0].stage,
    "suspended",
  );
  assert.equal(
    (
      await call("/admin/providers/" + id + "/status", "PATCH", {
        action: "active",
        reason: "Attempt to bypass reviewed activation",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call("/admin/providers/" + id + "/status", "PATCH", {
        action: "request_review",
        reason: "Synthetic return to admin review",
      })
    ).status,
    200,
  );
  assert.equal(
    (await db.select().from(profiles).where(eq(profiles.providerId, id)))[0]
      .status,
    "pending_review",
  );
});
test("provider management validates bounded filters and requires a decision reason", async () => {
  for (const query of ["limit=101", "offset=-1", "status=bogus", "kind=rides"])
    assert.equal((await call("/admin/providers?" + query)).status, 400);
  assert.equal(
    (
      await call("/admin/providers/" + id + "/status", "PATCH", {
        action: "suspend",
        reason: "",
      })
    ).status,
    400,
  );
});

test("unconfigured demo stores expose an explicit nonbookable setup state", async () => {
  const [old] = await db
    .select()
    .from(accounts)
    .where(eq(accounts.providerId, "rest-harbour"));
  try {
    if (old)
      await db
        .update(accounts)
        .set({ stripeChargesEnabled: false })
        .where(eq(accounts.providerId, "rest-harbour"));
    const r = await call("/bootstrap");
    assert.equal(r.status, 200);
    assert.equal(
      r.body.restaurants.find((p: any) => p.id === "rest-harbour")
        .paymentSetupReady,
      false,
    );
  } finally {
    if (old)
      await db
        .update(accounts)
        .set({ stripeChargesEnabled: old.stripeChargesEnabled })
        .where(eq(accounts.providerId, "rest-harbour"));
  }
});

test("an inconsistent active profile never offers a suspension action the server must reject", async () => {
  await db
    .update(profiles)
    .set({ status: "active" })
    .where(eq(profiles.providerId, id));
  await db
    .update(leads)
    .set({ linkedClerkUserId: run + "-wrong-owner" })
    .where(eq(leads.id, leadId));
  const r = await call("/admin/providers?q=" + run);
  assert.equal(r.body.items[0].canSuspend, false);
  assert.equal(r.body.items[0].canStartReview, false);
  assert.equal(
    (
      await call("/admin/providers/" + id + "/status", "PATCH", {
        action: "suspend",
        reason: "Attempt against mismatched ownership",
      })
    ).status,
    409,
  );
  assert.equal(
    (await db.select().from(profiles).where(eq(profiles.providerId, id)))[0]
      .status,
    "active",
  );
});

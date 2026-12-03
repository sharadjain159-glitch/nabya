import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import {
  db,
  pool,
  financialLockPool,
  marketplaceDriverProfiles as profiles,
  marketplaceDriverAccounts as accounts,
  marketplaceProviderAccounts as providers,
  marketplaceAcquisitionLeads as leads,
  marketplaceOrders as orders,
  marketplacePaymentAttempts as attempts,
} from "@workspace/db";
import {
  createStripeCheckout,
  StripeConnectError,
} from "../src/lib/stripe-connect";
const run = `parcel-setup-${randomUUID().slice(0, 8)}`,
  courier = `${run}-courier`,
  owner = `${run}-owner`,
  customer = `${run}-customer`;
const priorFetch = globalThis.fetch,
  priorSecret = process.env.STRIPE_SECRET_KEY,
  priorDomain = process.env.REPLIT_DEV_DOMAIN;
let posts = 0;
before(async () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_fixture_only";
  process.env.REPLIT_DEV_DOMAIN = "checkout-test.replit.dev";
  globalThis.fetch = (async () => {
    posts++;
    return new Response(
      JSON.stringify({
        id: `cs_test_${run}_${posts}`,
        livemode: false,
        payment_status: "unpaid",
        url: "https://checkout.stripe.test/fixture",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  await db
    .insert(profiles)
    .values({
      driverId: courier,
      name: "Synthetic Parcel courier",
      serviceArea: "Sydney",
      contactEmail: "fixture@example.invalid",
      contactPhone: "0400000000",
      vehicle: "Fixture van",
      registration: "TEST",
      services: ["parcel"],
      available: true,
      status: "active",
      transportRequirementsAcknowledged: true,
    });
  await db
    .insert(accounts)
    .values({
      driverId: courier,
      clerkUserId: owner,
      status: "active",
      stripeAccountId: `acct_${run}`,
      stripeAccountStatus: "active",
      stripeChargesEnabled: true,
      stripePayoutsEnabled: true,
      stripeDetailsSubmitted: true,
    });
});
after(async () => {
  globalThis.fetch = priorFetch;
  if (priorSecret === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = priorSecret;
  if (priorDomain === undefined) delete process.env.REPLIT_DEV_DOMAIN;
  else process.env.REPLIT_DEV_DOMAIN = priorDomain;
  await db.delete(attempts).where(like(attempts.resourceId, `${run}%`));
  await db.delete(orders).where(like(orders.id, `${run}%`));
  await db.delete(leads).where(like(leads.id, `${run}%`));
  await db.delete(providers).where(like(providers.providerId, `${run}%`));
  await db.delete(accounts).where(eq(accounts.driverId, courier));
  await db.delete(profiles).where(eq(profiles.driverId, courier));
  await financialLockPool.end();
  await pool.end();
});
async function quote(label: string) {
  const id = `${run}-${label}`;
  await db
    .insert(orders)
    .values({
      id,
      kind: "parcel",
      customerId: customer,
      providerId: "synthetic-parcel-catalog",
      providerName: "Synthetic transport",
      items: { items: [], metadata: { courierCommissionCents: 200 } },
      address: "Synthetic Sydney",
      subtotal: "10",
      deliveryFee: "0",
      total: "10",
      commission: "0",
      providerEarnings: "0",
      driverEarnings: "8",
      deliverySettlementPolicy: "parcel_completion_v1",
      status: "awaiting_payment",
      paymentStatus: "not_started",
    });
  return id;
}
for (const state of [
  "missing",
  "wrong-owner",
  "ambiguous",
  "role-conflict",
] as const)
  test(`Parcel Checkout rejects a ${state} courier before a Session can be created`, async () => {
    const leadId = `${run}-${state}-lead`;
    if (state !== "missing")
      await db
        .insert(leads)
        .values({
          id: leadId,
          category: "parcel",
          source: "synthetic_parcel_readiness",
          stage: "active",
          businessName: "Fixture courier",
          normalizedName: leadId,
          linkedDriverId: courier,
          linkedClerkUserId: state === "wrong-owner" ? `${owner}-other` : owner,
        });
    if (state === "ambiguous")
      await db
        .insert(leads)
        .values({
          id: `${leadId}-other`,
          category: "parcel",
          source: "synthetic_parcel_readiness",
          stage: "active",
          businessName: "Other fixture",
          normalizedName: `${leadId}-other`,
          linkedDriverId: courier,
          linkedClerkUserId: `${owner}-other`,
        });
    if (state === "role-conflict")
      await db
        .insert(providers)
        .values({
          providerId: `${run}-conflicting`,
          clerkUserId: owner,
          status: "active",
        });
    const id = await quote(state),
      before = posts;
    try {
      await assert.rejects(
        createStripeCheckout("order", id, customer, id, undefined, undefined),
        (e: unknown) =>
          e instanceof StripeConnectError && e.code === "recipient_not_ready",
      );
      assert.equal(posts, before);
      const [row] = await db.select().from(orders).where(eq(orders.id, id));
      assert.equal(row.driverId, null);
    } finally {
      await db.delete(leads).where(like(leads.id, `${leadId}%`));
      await db
        .delete(providers)
        .where(eq(providers.providerId, `${run}-conflicting`));
    }
  });
test("an owned active courier lead reserves exactly one eligible recipient", async () => {
  const leadId = `${run}-valid-lead`;
  await db
    .insert(leads)
    .values({
      id: leadId,
      category: "parcel",
      source: "synthetic_parcel_readiness",
      stage: "active",
      businessName: "Fixture courier",
      normalizedName: leadId,
      linkedDriverId: courier,
      linkedClerkUserId: owner,
    });
  const id = await quote("valid"),
    before = posts;
  const result = await createStripeCheckout(
    "order",
    id,
    customer,
    id,
    undefined,
    undefined,
  );
  assert.equal(result.status, "processing");
  assert.equal(posts, before + 1);
  const [row] = await db.select().from(orders).where(eq(orders.id, id));
  assert.equal(row.driverId, courier);
});

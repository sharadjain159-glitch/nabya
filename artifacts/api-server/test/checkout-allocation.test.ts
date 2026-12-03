import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool, marketplaceCheckoutAllocations, marketplacePaymentAttempts } from "@workspace/db";
import { buildCheckoutAllocation, freezeCheckoutAllocation } from "../src/lib/checkout-allocation";
import { createPricingSnapshot } from "../src/lib/pricing-policy";
import { calculateStripeCheckoutAmounts, type PaymentResource, PARCEL_COMPLETION_SETTLEMENT_POLICY, PLATFORM_COURIER_SETTLEMENT_POLICY } from "../src/lib/marketplace-payments";

after(() => pool.end());
const resource = (kind: string): PaymentResource => ({
  id: "allocation-resource", type: kind === "rides" ? "ride" : "order", serviceKind: kind === "rides" ? undefined : kind,
  customerId: "customer", providerId: "provider", amountCents: 1000, commissionCents: kind === "parcel" ? 0 : 140,
  subtotalCents: 1000, deliveryFeeCents: 0, courierCommissionCents: kind === "parcel" ? 200 : 0,
  providerEarningsCents: kind === "parcel" || kind === "rides" ? 0 : 860,
  driverEarningsCents: kind === "parcel" ? 800 : kind === "rides" ? 860 : 0,
  assignedDriverId: kind === "parcel" || kind === "rides" ? "courier" : undefined,
  deliverySettlementPolicy: kind === "parcel" ? PARCEL_COMPLETION_SETTLEMENT_POLICY :
    kind === "rides" || kind === "trades" ? null : PLATFORM_COURIER_SETTLEMENT_POLICY,
  pricingSnapshot: createPricingSnapshot(14), paymentStatus: "processing", paymentId: null, lifecycleStatus: "awaiting_payment",
});

test("all eight service allocations balance, with Parcel and ride proceeds held on the platform", () => {
  for (const kind of ["food", "pharmacy", "grocery", "shopping", "laundry", "trades", "parcel", "rides"]) {
    const r = resource(kind), held = ["parcel", "rides"].includes(kind);
    const allocation = buildCheckoutAllocation({ paymentId: "payment", mode: "live", resource: r,
      destination: held ? null : "acct_provider", courierDestination: held ? "acct_courier" : null });
    assert.equal(allocation.amounts.customerTotalCents, 1220);
    assert.equal(allocation.provider.amountCents + allocation.courier.amountCents + allocation.platformRetainedCents, 1220);
    assert.equal(allocation.captureDestination, held ? null : "acct_provider");
    assert.equal(allocation.taxDocumentIssued, false);
  }
  const r = { ...resource("food"), amountCents: 1500, deliveryFeeCents: 500, driverEarningsCents: 400, courierCommissionCents: 100, assignedDriverId: "courier" };
  assert.equal(buildCheckoutAllocation({ paymentId: "payment", mode: "live", resource: r,
    destination: "acct_provider", courierDestination: "acct_courier" }).platformRetainedCents, 460);
});

test("invalid entitlements, missing LIVE pricing and wrong recipients fail before collection", () => {
  const input = { paymentId: "payment", mode: "live" as const, resource: resource("food"), destination: "acct_provider", courierDestination: null };
  for (const r of [{ ...input.resource, providerEarningsCents: 900 }, { ...input.resource, pricingSnapshot: null },
    { ...input.resource, commissionCents: -1 }, { ...input.resource, driverEarningsCents: 1 }]) {
    assert.throws(() => buildCheckoutAllocation({ ...input, resource: r }));
  }
  assert.throws(() => buildCheckoutAllocation({ ...input, destination: null }));
});

test("freezing is concurrent-idempotent and rejects changes without altering the original snapshot", async () => {
  const id = `allocation-${randomUUID()}`, r = resource("parcel");
  await db.insert(marketplacePaymentAttempts).values({ id, resourceType: r.type, resourceId: r.id, customerId: r.customerId,
    amountCents: calculateStripeCheckoutAmounts(r).customerTotalCents, currency: "aud", idempotencyKey: id, status: "processing", stripeMode: "live" });
  const input = { paymentId: id, mode: "live" as const, resource: r, destination: null, courierDestination: "acct_courier" };
  try {
    const snapshots = await Promise.all([freezeCheckoutAllocation(input), freezeCheckoutAllocation(input)]);
    assert.deepEqual(snapshots[0], snapshots[1]);
    const [before] = await db.select().from(marketplaceCheckoutAllocations).where(eq(marketplaceCheckoutAllocations.paymentId, id));
    await assert.rejects(freezeCheckoutAllocation({ ...input, courierDestination: "acct_other" }), /allocation.*changed/i);
    assert.deepEqual((await db.select().from(marketplaceCheckoutAllocations).where(eq(marketplaceCheckoutAllocations.paymentId, id)))[0], before);
  } finally {
    await db.delete(marketplaceCheckoutAllocations).where(eq(marketplaceCheckoutAllocations.paymentId, id));
    await db.delete(marketplacePaymentAttempts).where(eq(marketplacePaymentAttempts.id, id));
  }
});

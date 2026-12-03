import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { eq, like } from "drizzle-orm";
import app from "../src/app";
import { db, pool, marketplaceDriverAccounts as accounts, marketplaceDriverProfiles as profiles, marketplaceAcquisitionLeads as leads,
  marketplaceOrders as orders, marketplaceRides as rides, marketplaceRideVehicleEligibility as vehicles,
  marketplacePaymentAttempts as payments, marketplaceTransactionLocations as locations } from "@workspace/db";
import { reserveCheckoutRecipient } from "../src/lib/checkout-recipient-reservation";
import { findPaymentResource } from "../src/lib/marketplace-payments";

const run = `reservation-${randomUUID()}`, customer = `${run}-customer`;
let server: Server, base: string;
const driver = (suffix: string) => `${run}-${suffix}`;
before(async () => {
  for (const suffix of ["a", "b"]) {
    const id = driver(suffix);
    await db.insert(profiles).values({ driverId: id, name: "Fixture driver", contactEmail: "driver@example.invalid", contactPhone: "0000",
      serviceArea: "NSW", vehicle: "Car", registration: "FIXTURE", services: ["rides", "food"], available: true, status: "active" });
    await db.insert(accounts).values({ driverId: id, clerkUserId: `${id}-owner`, stripeAccountId: `acct_${suffix}_${run.replaceAll("-", "_")}`,
      stripeAccountStatus: "active", stripeChargesEnabled: true, stripePayoutsEnabled: true, stripeDetailsSubmitted: true });
    await db.insert(leads).values({ id: `${id}-lead`, category: "rides", stage: "active", source: "isolated_unit_fixture", businessName: id,
      normalizedName: id, linkedClerkUserId: `${id}-owner`, linkedDriverId: id });
    await db.insert(vehicles).values({ driverId: id, jurisdictionCode: "NSW", vehicleYear: new Date().getFullYear(), doors: 4, seats: 5,
      registrationStatus: "verified", ctpStatus: "verified", roadworthinessStatus: "verified", rideshareInsuranceStatus: "verified",
      seatbeltsWorking: true, windowsWorking: true, climateControlWorking: true, safeConditionAttested: true, cleanInteriorAttested: true,
      bodySuitableAttested: true, standardReviewStatus: "approved" });
  }
  server = createServer(app); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string"); base = `http://127.0.0.1:${address.port}`;
});
async function quote(id: string, ride = false) {
  if (ride) {
    await db.insert(rides).values({ id, customerId: customer, pickup: "Fixture pickup", destination: "Fixture destination", distance: "5", duration: "10 min",
      fare: "10", commission: "1.4", driverEarnings: "8.6", status: "awaiting_payment" });
    await db.insert(locations).values({ id: `${id}-pickup`, resourceType: "ride", resourceId: id, locationType: "passenger_pickup",
      address: "Fixture pickup", jurisdictionCode: "NSW", source: "geocoded" });
  } else await db.insert(orders).values({ id, customerId: customer, kind: "food", providerId: "fixture-provider", providerName: "Fixture",
    items: { items: [] }, address: "Fixture address", subtotal: "10", deliveryFee: "5", total: "15", commission: "1.4", providerEarnings: "8.6", driverEarnings: "4", status: "awaiting_payment" });
  return (await findPaymentResource(ride ? "ride" : "order", id))!;
}
test("ownership and unknown Stripe outcomes cannot nominate another recipient", async () => {
  const r = await quote(`${run}-owned`); let calls = 0;
  await assert.rejects(reserveCheckoutRecipient({ ...r, customerId: "foreign" }, async () => { calls++; return "acct_never"; }), { code: "checkout_draft_required" });
  assert.equal(calls, 0);
  await assert.rejects(reserveCheckoutRecipient(r, async () => { calls++; throw Object.assign(new Error("Stripe unavailable"), { statusCode: 503 }); }), /Stripe unavailable/);
  assert.equal(calls, 1);
  assert.equal((await db.select().from(orders).where(eq(orders.id, r.id)))[0].driverId, null);
});
test("competing courier nominations cannot overwrite the winner", async () => {
  const r = await quote(`${run}-race`); let invocations = 0;
  const verify = async (_r: unknown, id?: string) => {
    invocations++;
    if (invocations === 1) await new Promise(resolve => setTimeout(resolve, 40));
    else if (id === driver("a")) throw Object.assign(new Error("Ineligible"), { statusCode: 409 });
    return `acct_${id!.replaceAll("-", "_")}`;
  };
  const results = await Promise.allSettled([reserveCheckoutRecipient({ ...r }, verify), reserveCheckoutRecipient({ ...r }, verify)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((await db.select().from(orders).where(eq(orders.id, r.id)))[0].driverId, driver("b"));
});
for (const route of ["ride-status", "request-decision"]) test(`${route}: nominated driver accepts through the existing authenticated journey`, async () => {
  const r = await quote(`${run}-${route}`, true);
  await reserveCheckoutRecipient(r, async (_resource, id) => `acct_${id!.replaceAll("-", "_")}`);
  const [reserved] = await db.select().from(rides).where(eq(rides.id, r.id));
  assert.equal(reserved.driver, null, "nomination does not invent an accepted driver profile");
  const pay = `${r.id}-payment`;
  await db.insert(payments).values({ id: pay, resourceType: "ride", resourceId: r.id, customerId: customer, amountCents: 1220, currency: "aud",
    idempotencyKey: pay, stripeMode: "test", status: "paid", captureStatus: "succeeded" });
  await db.update(rides).set({ paymentId: pay, paymentStatus: "paid", status: "Searching for Driver" }).where(eq(rides.id, r.id));
  const accept = (id: string) => fetch(`${base}/api/${route === "ride-status" ? `rides/${r.id}/status` : `requests/${r.id}/decision`}`, {
    method: "PATCH", headers: { "content-type": "application/json", "x-test-user-id": `${id}-owner`, "x-test-role": "driver" },
    body: JSON.stringify(route === "ride-status" ? { status: "accepted" } : { decision: "accept" }),
  });
  assert.ok([404, 409].includes((await accept(driver("b"))).status));
  const result = await accept(driver("a")); assert.equal(result.status, 200, await result.text());
  const [accepted] = await db.select().from(rides).where(eq(rides.id, r.id));
  assert.equal((accepted.driver as { id: string }).id, driver("a"));
});
after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  for (const t of [orders, rides]) await db.delete(t).where(like(t.id, `${run}%`));
  await db.delete(payments).where(like(payments.resourceId, `${run}%`));
  await db.delete(locations).where(like(locations.resourceId, `${run}%`));
  await db.delete(vehicles).where(like(vehicles.driverId, `${run}%`));
  await db.delete(leads).where(like(leads.id, `${run}%`));
  await db.delete(accounts).where(like(accounts.driverId, `${run}%`));
  await db.delete(profiles).where(like(profiles.driverId, `${run}%`));
  await pool.end();
});

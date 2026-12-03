import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { eq, inArray, like } from "drizzle-orm";
import {
  db, pool, financialLockPool, marketplaceOrders as orders,
  marketplaceRides as rides, marketplacePaymentAttempts as attempts,
  marketplaceRefunds as refunds, marketplaceSupportCases as cases,
  marketplaceSupportCaseEvents as events, marketplaceSupportCaseNotes as notes,
  marketplacePaymentDisputes as disputes, marketplacePaymentEvents as paymentEvents,
  marketplaceFraudSignals as signals, marketplaceQualityHistory as quality,
  marketplaceReviews as reviews,
  marketplaceDriverProfiles as drivers,
} from "@workspace/db";
import app from "../src/app";
import { reconcileOrderStripeRefunds, createAdminResourceStripeRefund } from "../src/lib/stripe-refunds";

const run = `refund-case-${randomUUID().slice(0, 8)}`;
const oldFetch = globalThis.fetch, oldKey = process.env.STRIPE_SECRET_KEY;
let server: Server, base: string;
let refunded = 1420, reversalMissing = false, allowPlatformRefund = false;
let postedRefund: Record<string, unknown> | null = null;
const heldIntents = new Set<string>();
before(async () => {
  await db.insert(drivers).values({ driverId: run, name: "Synthetic review driver", serviceArea: "Fixture only",
    contactEmail: "fixture@example.invalid", contactPhone: "0400000000", vehicle: "Fixture", registration: "FIXTURE", services: ["rides"] });
  process.env.STRIPE_SECRET_KEY = "sk_test_refund_case_fixture";
  globalThis.fetch = (async (input, init) => {
    if (!String(input).startsWith("https://api.stripe.com/")) return oldFetch(input, init);
    if (init?.method === "POST") {
      assert.ok(allowPlatformRefund, "reconciliation must not create a refund");
      assert.equal(new URL(String(input)).pathname, "/v1/refunds");
      const body = new URLSearchParams(String(init.body));
      assert.equal(body.get("reverse_transfer"), null);
      assert.equal(body.get("refund_application_fee"), null);
      postedRefund = { id: "re_platform_fixture", amount: Number(body.get("amount")), currency: "aud", status: "succeeded",
        payment_intent: body.get("payment_intent"), metadata: { nabya_refund_id: body.get("metadata[nabya_refund_id]") } };
      return new Response(JSON.stringify(postedRefund), { status: 200 });
    }
    const url = new URL(String(input));
    const id = url.pathname.split("/").at(-1)!;
    let object: object;
    if (url.pathname === "/v1/refunds") {
      const intent = url.searchParams.get("payment_intent")!;
      object = { data: postedRefund?.payment_intent === intent ? [postedRefund] : [{ id: `re_${intent}`, amount: refunded, currency: "aud", status: "succeeded", payment_intent: intent,
        transfer_reversal: reversalMissing || heldIntents.has(intent) ? null : `trr_${intent}` }], has_more: false };
    } else if (url.pathname.startsWith("/v1/payment_intents/")) {
      object = { id, livemode: false, amount: 1420, currency: "aud", latest_charge: `ch_${id}` };
    } else if (url.pathname.startsWith("/v1/charges/")) {
      const intent = id.slice(3), order = intent.includes("-order-") && !heldIntents.has(intent);
      object = { id, livemode: false, amount: 1420, currency: "aud", payment_intent: intent,
        ...(heldIntents.has(intent) ? { transfer_group: intent, metadata: { payment_id: intent.slice(3) + "-pay", resource_type: "order", resource_id: intent.slice(3), settlement_policy: "parcel_completion_v1" } } : {}),
        ...(order ? { transfer_data: { destination: "acct_refund_case" }, transfer: `tr_${intent}`, transfer_group: intent } : {}) };
    } else if (url.pathname.includes("/reversals/")) {
      object = { id, transfer: `tr_${id.slice(4)}`, amount: refunded };
    } else if (url.pathname.startsWith("/v1/transfers/")) {
      object = { id, livemode: false, amount: 1420, amount_reversed: refunded, currency: "aud",
        destination: "acct_refund_case", transfer_group: id.slice(3) };
    } else throw new Error(`Unexpected mock path ${url.pathname}`);
    return new Response(JSON.stringify(object), { status: 200 });
  }) as typeof fetch;
  server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  base = `http://127.0.0.1:${address.port}`;
});
after(async () => {
  globalThis.fetch = oldFetch;
  if (oldKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = oldKey;
  await new Promise<void>(resolve => server.close(() => resolve()));
  const rows = await db.select({ id: cases.id }).from(cases).where(like(cases.id, `${run}%`));
  if (rows.length) {
    await db.delete(notes).where(inArray(notes.caseId, rows.map(row => row.id)));
    await db.delete(events).where(inArray(events.caseId, rows.map(row => row.id)));
  }
  // API-generated case IDs are associated with this fixture customer instead.
  const generated = await db.select({ id: cases.id }).from(cases).where(like(cases.customerId, `${run}%`));
  if (generated.length) {
    await db.delete(events).where(inArray(events.caseId, generated.map(row => row.id)));
    await db.delete(notes).where(inArray(notes.caseId, generated.map(row => row.id)));
  }
  await db.delete(signals).where(like(signals.subjectId, `${run}%`));
  await db.delete(reviews).where(like(reviews.customerId, `${run}%`));
  await db.delete(quality).where(eq(quality.subjectId, run));
  await db.delete(cases).where(like(cases.customerId, `${run}%`));
  await db.delete(disputes).where(like(disputes.paymentId, `${run}%`));
  await db.delete(refunds).where(like(refunds.resourceId, `${run}%`));
  await db.delete(paymentEvents).where(like(paymentEvents.paymentId, `${run}%`));
  await db.delete(attempts).where(like(attempts.resourceId, `${run}%`));
  await db.delete(orders).where(like(orders.id, `${run}%`));
  await db.delete(rides).where(like(rides.id, `${run}%`));
  await db.delete(drivers).where(eq(drivers.driverId, run));
  await pool.end(); await financialLockPool.end();
});

async function fixture(type: "order" | "ride", suffix: string, parcelHeld = false) {
  refunded = 1420; reversalMissing = false; allowPlatformRefund = false; postedRefund = null;
  const id = `${run}-${type}-${suffix}`, paymentId = `${id}-pay`, intent = `pi_${id}`;
  if (parcelHeld) heldIntents.add(intent);
  const common = { id, customerId: id, paymentId, paymentStatus: "paid", status: "pending" };
  if (type === "order") await db.insert(orders).values({ ...common, kind: "food", providerId: run, providerName: "Fixture",
    items: { items: [] }, address: "Fixture address", subtotal: "10", deliveryFee: "2", total: "12",
    commission: "1.4", providerEarnings: "8.6", driverEarnings: "1.6",
    ...(parcelHeld ? { kind: "parcel", deliverySettlementPolicy: "parcel_completion_v1", subtotal: "12", deliveryFee: "0",
      commission: "0", providerEarnings: "0", driverEarnings: "9.6", items: { items: [], metadata: { courierCommissionCents: 240 } } } : {}) });
  else await db.insert(rides).values({ ...common, pickup: "A", destination: "B", distance: "1", duration: "5 min",
    fare: "12", commission: "1.68", driverEarnings: "10.32" });
  await db.insert(attempts).values({ id: paymentId, resourceType: type, resourceId: id, customerId: id,
    status: "paid", captureStatus: "succeeded", stripeMode: "test", amountCents: 1420, currency: "aud",
    stripePaymentIntentId: intent, stripeDestinationAccountId: type === "order" && !parcelHeld ? "acct_refund_case" : null,
    stripeTransferGroup: intent, idempotencyKey: paymentId });
  return { id, paymentId };
}
async function support(type: "order" | "ride", id: string, extra: Record<string, unknown> = {}, user = id) {
  const response = await fetch(`${base}/api/cases`, { method: "POST", headers: { "content-type": "application/json", "x-test-user-id": user },
    body: JSON.stringify({ serviceType: type === "order" ? "food" : "rides", transactionType: type, transactionId: id,
      category: "refund_cancellation_dispute", severity: "routine", summary: "Please review this refund request", refundOnly: true, ...extra }) });
  return { status: response.status, body: await response.json() as any };
}

for (const type of ["order", "ride"] as const) {
  test(`${type}: refund-only intake freezes the owned payment and full reconciliation closes once`, async () => {
    const { id, paymentId } = await fixture(type, "full");
    const created = await support(type, id); assert.equal(created.status, 201);
    const [linked] = await db.select().from(cases).where(eq(cases.id, created.body.id));
    assert.equal(linked.refundPaymentId, paymentId);
    await Promise.all([reconcileOrderStripeRefunds(paymentId), reconcileOrderStripeRefunds(paymentId)]);
    const [closed] = await db.select().from(cases).where(eq(cases.id, created.body.id));
    assert.equal(closed.status, "closed"); assert.ok(closed.closedAt); assert.ok(closed.resolvedAt);
    const audit = await db.select().from(events).where(eq(events.caseId, closed.id));
    assert.equal(audit.filter(event => event.toStatus === "closed").length, 1);
    assert.equal(audit.find(event => event.toStatus === "closed")?.actorRole, "system");
  });
  test(`${type}: partial refund remains open`, async () => {
    const { id, paymentId } = await fixture(type, "partial");
    const created = await support(type, id);
    refunded = 100;
    await reconcileOrderStripeRefunds(paymentId);
    assert.equal((await db.select().from(cases).where(eq(cases.id, created.body.id)))[0].status, "open");
    // A Stripe refund amount is immutable. Use a fresh fixture for the full-refund case above.
  });
}
for (const [name, extra] of [
  ["general refund complaint", { refundOnly: false }],
  ["service complaint", { refundOnly: false, category: "service_quality" }],
  ["safety complaint", { refundOnly: false, category: "safety_concern", severity: "serious" }],
] as const) test(`${name} stays open after a full refund`, async () => {
  const { id, paymentId } = await fixture("ride", name.replaceAll(" ", "-"));
  const created = await support("ride", id, extra); assert.equal(created.status, 201);
  await reconcileOrderStripeRefunds(paymentId);
  assert.equal((await db.select().from(cases).where(eq(cases.id, created.body.id)))[0].status, "open");
});
test("refund-only intake rejects safety, missing payment and other-customer linkage", async () => {
  const { id } = await fixture("ride", "intake-guards");
  assert.equal((await support("ride", id, { category: "safety_concern" })).status, 400);
  assert.equal((await support("ride", id, { severity: "serious" })).status, 400);
  assert.equal((await support("ride", id, {}, "another-customer")).status, 404);
  await db.update(rides).set({ paymentId: null }).where(eq(rides.id, id));
  assert.equal((await support("ride", id)).status, 409);
});
test("a recorded dispute prevents closure even after the full refund is verified", async () => {
  const { id, paymentId } = await fixture("ride", "disputed");
  const created = await support("ride", id);
  await db.insert(disputes).values({ id: `${run}-dispute`, paymentId, resourceType: "ride", resourceId: id,
    amountCents: 1420, reason: "fixture", status: "needs_response", stripeDisputeId: `dp_${run}` });
  await reconcileOrderStripeRefunds(paymentId);
  assert.equal((await db.select().from(cases).where(eq(cases.id, created.body.id)))[0].status, "open");
});
test("unresolved destination reversal keeps the explicitly linked case open", async () => {
  const { id, paymentId } = await fixture("order", "unresolved");
  const created = await support("order", id); reversalMissing = true;
  await assert.rejects(reconcileOrderStripeRefunds(paymentId), /reversal is missing/);
  assert.equal((await db.select().from(cases).where(eq(cases.id, created.body.id)))[0].status, "open");
});
test("a case taken under admin review stays open for the admin", async () => {
  const { id, paymentId } = await fixture("ride", "admin-review");
  const created = await support("ride", id);
  await db.update(cases).set({ status: "under_review" }).where(eq(cases.id, created.body.id));
  await reconcileOrderStripeRefunds(paymentId);
  assert.equal((await db.select().from(cases).where(eq(cases.id, created.body.id)))[0].status, "under_review");
});
test("additional case notes prevent automatic closure", async () => {
  const { id, paymentId } = await fixture("ride", "other-issue");
  const created = await support("ride", id);
  await db.insert(notes).values({ id: `${run}-note`, caseId: created.body.id, authorId: "fixture-admin",
    visibility: "internal", note: "A separate service issue still needs investigation." });
  await reconcileOrderStripeRefunds(paymentId);
  assert.equal((await db.select().from(cases).where(eq(cases.id, created.body.id)))[0].status, "open");
});
test("an ambiguous local refund reservation prevents closure despite a full Stripe refund", async () => {
  const { id, paymentId } = await fixture("ride", "ambiguous");
  const created = await support("ride", id);
  await db.insert(refunds).values({ id: `${run}-unknown`, paymentId, resourceType: "ride", resourceId: id,
    amountCents: 1, reason: "unknown original request", status: "processing", idempotencyKey: `${run}-unknown` });
  await reconcileOrderStripeRefunds(paymentId);
  assert.equal((await db.select().from(cases).where(eq(cases.id, created.body.id)))[0].status, "open");
});
for (const type of ["order", "ride"] as const) test(`${type}: completed service remains reviewable after full refund; never-supplied jobs do not`, async () => {
  const { id, paymentId } = await fixture(type, "review-eligibility");
  const table = type === "order" ? orders : rides;
  await db.update(table).set({ status: "completed", driverId: run }).where(eq(table.id, id));
  await reconcileOrderStripeRefunds(paymentId);
  assert.equal((await db.select().from(table).where(eq(table.id, id)))[0].status, "completed");
  const review = (user = id) => fetch(`${base}/api/reviews`, { method: "POST",
    headers: { "content-type": "application/json", "x-test-user-id": user },
    body: JSON.stringify({ transactionType: type, transactionId: id,
      subjectType: type === "order" ? "provider" : "driver", rating: 2, reviewText: "Service performed, later refunded." }) });
  assert.equal((await review("another-customer")).status, 404);
  assert.equal((await review()).status, 201);
  assert.equal((await review()).status, 409);
  await db.update(table).set({ status: "cancelled" }).where(eq(table.id, id));
  assert.equal((await review()).status, 409);
});

test("completion-held Parcel can refund before courier transfer without destination-reversal flags", async () => {
  const { id, paymentId } = await fixture("order", "parcel-held-refund", true);
  const created = await support("order", id, { serviceType: "parcel" }); assert.equal(created.status, 201);
  allowPlatformRefund = true;
  const result = await createAdminResourceStripeRefund("order", id, 1420, "TEST provider unable to fulfil", `parcel-held-${id}`);
  assert.equal(result.status, "succeeded");
  assert.equal(result.paymentStatus, "refunded");
  assert.equal((await db.select().from(cases).where(eq(cases.id, created.body.id)))[0].status, "closed");
  assert.equal((await db.select().from(attempts).where(eq(attempts.id, paymentId)))[0].status, "refunded");
});
test("new Parcel receipt identifies its reserved courier rather than the catalogue provider", async () => {
  const { id } = await fixture("order", "parcel-receipt", true);
  await db.update(orders).set({ driverId: run, providerName: "Catalogue listing, not the courier" }).where(eq(orders.id, id));
  const response = await fetch(`${base}/api/orders/${id}/receipt`, { headers: { "x-test-user-id": id } });
  assert.equal(response.status, 200);
  const receipt = await response.json() as any;
  assert.equal(receipt.suppliedBy.name, "Synthetic review driver");
  assert.equal(receipt.documentType, "Customer receipt");
  assert.doesNotMatch(JSON.stringify(receipt), /fixture@example.invalid|0400000000|commission|Earnings/);
});

import assert from "node:assert/strict";
import { randomUUID, createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { eq, inArray } from "drizzle-orm";
import {
  db, pool, marketplaceConversions, marketplaceConversionContexts,
  marketplaceProviderProfiles, marketplaceProviderAccounts, marketplaceDriverProfiles,
  marketplaceDriverAccounts, marketplaceAcquisitionLeads, marketplaceAcquisitionLeadActivities,
  marketplaceOnboardingReviews, marketplacePaymentAttempts, marketplacePaymentEvents,
  marketplaceOrders, marketplaceRides, marketplaceRefunds,
} from "@workspace/db";
import app from "../src/app";
import {
  CONVERSION_NAMES, capturePurchase, captureCheckout, trackConversionEvent,
  sanitizeAttribution, purchaseSuppression, registrationEvent, ATTRIBUTION_TTL_MS,
} from "../src/lib/conversions";
import { completedSignupMatches } from "../src/routes/conversions";
import { processStripeWebhook, reconcileStripeCheckoutSession } from "../src/lib/stripe-connect";
import { checkoutReturnUrls } from "../src/lib/checkout-return-urls";

const prefix = `conversion-fixture-${randomUUID()}`;
const users = [prefix, `${prefix}-parcel`, `${prefix}-rides`, `${prefix}-failed`];
const subjects: string[] = [];
const payments: string[] = [];
const resources: string[] = [];
const attribution = { capturedAt: Date.now(), utm_source: "fixture", gclid: "bounded_click_id", landing: "food" };
let server: Server;
let url: string;
const nativeFetch = globalThis.fetch;

async function request(path: string, user = prefix, body?: unknown, method = "POST") {
  const response = await nativeFetch(`${url}/api${path}`, {
    method, headers: {
      "content-type": "application/json", "x-test-user-id": user,
      "x-test-role": user.endsWith("-admin") ? "admin" : "customer",
      "x-nabya-attribution": JSON.stringify(attribution),
    }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
async function events(userId = prefix) {
  return db.select().from(marketplaceConversions).where(eq(marketplaceConversions.userId, userId));
}
async function waitForEvent(userId: string, name: string) {
  for (let i = 0; i < 50; i++) {
    const found = (await events(userId)).find((event) => event.name === name);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Missing ${name}`);
}
const providerInput = {
  name: "Conversion fixture business", kind: "food", serviceArea: "Sydney",
  contactEmail: "conversion-fixture@example.test", contactPhone: "0400000000",
  isOpen: false, services: ["Delivery"],
  offerings: [{ name: "Fixture", description: "Fixture only", category: "Food", price: 10 }],
};
before(async () => {
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server unavailable");
    url = `http://127.0.0.1:${address.port}`; resolve();
  }));
});
after(async () => {
  globalThis.fetch = nativeFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.delete(marketplaceConversions).where(inArray(marketplaceConversions.userId, users));
  await db.delete(marketplaceConversions).where(inArray(marketplaceConversions.subjectId, subjects));
  if (payments.length) {
    await db.delete(marketplaceConversionContexts).where(inArray(marketplaceConversionContexts.paymentId, payments));
    await db.delete(marketplaceRefunds).where(inArray(marketplaceRefunds.paymentId, payments));
    await db.delete(marketplacePaymentEvents).where(inArray(marketplacePaymentEvents.paymentId, payments));
    await db.delete(marketplacePaymentAttempts).where(inArray(marketplacePaymentAttempts.id, payments));
  }
  if (resources.length) {
    await db.delete(marketplaceOrders).where(inArray(marketplaceOrders.id, resources));
    await db.delete(marketplaceRides).where(inArray(marketplaceRides.id, resources));
  }
  const leads = await db.select().from(marketplaceAcquisitionLeads).where(inArray(marketplaceAcquisitionLeads.linkedClerkUserId, users));
  if (leads.length) {
    await db.delete(marketplaceAcquisitionLeadActivities).where(inArray(marketplaceAcquisitionLeadActivities.leadId, leads.map((lead) => lead.id)));
    await db.delete(marketplaceAcquisitionLeads).where(inArray(marketplaceAcquisitionLeads.id, leads.map((lead) => lead.id)));
  }
  if (subjects.length) await db.delete(marketplaceOnboardingReviews).where(inArray(marketplaceOnboardingReviews.subjectId, subjects));
  await db.delete(marketplaceProviderAccounts).where(inArray(marketplaceProviderAccounts.clerkUserId, users));
  await db.delete(marketplaceDriverAccounts).where(inArray(marketplaceDriverAccounts.clerkUserId, users));
  if (subjects.length) {
    await db.delete(marketplaceProviderProfiles).where(inArray(marketplaceProviderProfiles.providerId, subjects));
    await db.delete(marketplaceDriverProfiles).where(inArray(marketplaceDriverProfiles.driverId, subjects));
  }
  await pool.end();
});

test("the canonical contract contains exactly the nine requested names", () => {
  assert.deepEqual(CONVERSION_NAMES, ["ProviderRegistrationStarted", "ProviderRegistrationCompleted",
    "CourierRegistrationCompleted", "DriverRegistrationCompleted", "ProviderApproved", "CustomerSignup",
    "ServiceViewed", "CheckoutStarted", "OrderCompleted"]);
});
test("attribution rejects unknown fields, URLs, contacts, overlong tokens, stale and future timestamps", () => {
  assert.deepEqual(sanitizeAttribution(attribution), attribution);
  for (const invalid of [
    { ...attribution, password: "not-stored" }, { ...attribution, utm_source: "a".repeat(201) },
    { ...attribution, utm_source: "contact@example.test" }, { ...attribution, landing: "/account?secret=1" },
    { ...attribution, referrerHost: "https://example.test/path?private=1" },
    { ...attribution, capturedAt: Date.now() - ATTRIBUTION_TTL_MS - 1000 },
    { ...attribution, capturedAt: Date.now() + 120_000 },
  ]) assert.equal(sanitizeAttribution(invalid), null);
});
test("only allowlisted client intents are accepted; server conversion/identity/value forgery is rejected", async () => {
  for (const name of CONVERSION_NAMES.filter((name) => !["ServiceViewed", "ProviderRegistrationStarted"].includes(name))) {
    assert.equal((await request("/conversions/intents", prefix, { name, service: "food", attemptId: randomUUID() })).status, 400);
  }
  assert.equal((await request("/conversions/intents", prefix, { name: "ServiceViewed", service: "food", attemptId: randomUUID(), userId: "forged", valueCents: 999 })).status, 400);
  assert.equal((await request("/conversions/intents", prefix, { name: "ServiceViewed", service: "unknown", attemptId: randomUUID() })).status, 400);
  assert.equal((await request("/conversions/intents", prefix, { name: "ServiceViewed", service: "food", attemptId: "x".repeat(5000) })).status, 400);
  const intent = { name: "ProviderRegistrationStarted", service: "food", attemptId: randomUUID() };
  await Promise.all([request("/conversions/intents", prefix, intent), request("/conversions/intents", prefix, intent)]);
  assert.equal((await events()).filter((event) => event.name === intent.name).length, 1);
  for (const service of ["food", "pharmacy", "grocery", "parcel", "laundry", "trades", "shopping", "rides"]) {
    const view = { name: "ServiceViewed", service, attemptId: randomUUID() };
    await request("/conversions/intents", prefix, view);
    await request("/conversions/intents", prefix, view);
  }
  assert.equal((await events()).filter((event) => event.name === "ServiceViewed").length, 8);
});
test("owned profile creation, not failed submission/update/lead/legacy claim, completes provider registration", async () => {
  assert.equal((await request("/provider/profile", users[3], { ...providerInput, name: "" })).status, 400);
  assert.equal((await events(users[3])).length, 0);
  const created = await request("/provider/profile", prefix, providerInput);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  subjects.push(created.body.providerId);
  const event = await waitForEvent(prefix, "ProviderRegistrationCompleted");
  assert.equal(event.subjectId, created.body.providerId);
  assert.equal(event.service, "food");
  assert.deepEqual(event.attribution, attribution);
  assert.equal(created.body.status, "pending_review");
  assert.equal((await request("/provider/profile", prefix, providerInput)).status, 409);
  assert.equal((await request("/provider/profile", prefix, providerInput, "PATCH")).status, 200);
  await request("/conversions/intents", prefix, { name: "ProviderRegistrationStarted", service: "food", attemptId: randomUUID() });
  assert.equal((await events()).filter((event) => event.name === "ProviderRegistrationCompleted").length, 1);
  assert.equal((await events()).filter((event) => event.name === "ProviderRegistrationStarted").length, 1, "existing profile editor adds no start");
});
test("courier and rides-driver registration use committed intended category even with both capabilities", async () => {
  for (const [index, category, expected] of [[1, "parcel", "CourierRegistrationCompleted"], [2, "rides", "DriverRegistrationCompleted"]] as const) {
    await db.insert(marketplaceAcquisitionLeads).values({
      id: `${prefix}-lead-${category}`, category, stage: "application_started",
      driverEligibilityApprovedAt: new Date(), source: "test_fixture",
      businessName: "Conversion driver fixture", email: `${category}@example.test`,
      normalizedName: `${prefix}-${category}`, normalizedEmail: `${prefix}-${category}@example.test`,
      linkedClerkUserId: users[index],
    });
    const input = { name: "Conversion driver fixture", serviceArea: "Sydney",
      contactEmail: `${category}@example.test`, contactPhone: "0400000000", vehicle: "Fixture",
      registration: "FIXTURE", services: ["parcel", "rides"], available: false,
      transportRequirementsAcknowledged: true };
    const created = await request("/driver/profile", users[index], input);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    subjects.push(created.body.driverId);
    assert.equal((await waitForEvent(users[index], expected)).service, category);
    assert.equal((await request("/driver/profile", users[index], input)).status, 409);
    assert.equal((await request("/driver/profile", users[index], input, "PATCH")).status, 200);
    assert.equal((await events(users[index])).length, 1);
  }
  assert.equal(registrationEvent("parcel", ["rides"]), null);
  assert.equal(registrationEvent("trades", ["trades"]), null);
  assert.equal((await request("/driver/profile", users[3], {
    name: "Not invited", serviceArea: "Sydney", contactEmail: "failed@example.test", contactPhone: "0400000000",
    vehicle: "Fixture", registration: "FIXTURE", services: ["parcel"], available: false,
    transportRequirementsAcknowledged: true,
  })).status, 403);
  assert.equal((await events(users[3])).length, 0);
});
test("only the first committed successful actual provider approval converts; re-review/rejection are excluded", async () => {
  const providerId = subjects[0];
  await db.update(marketplaceProviderAccounts).set({
    stripeAccountId: "acct_test_conversion_fixture", stripeAccountStatus: "active",
    stripeChargesEnabled: true, stripePayoutsEnabled: true, stripeDetailsSubmitted: true,
  }).where(eq(marketplaceProviderAccounts.clerkUserId, prefix));
  await db.update(marketplaceAcquisitionLeads).set({ stage: "under_review" }).where(eq(marketplaceAcquisitionLeads.linkedClerkUserId, prefix));
  const checklist = ["business_identity_verified", "contact_verified", "service_area_verified", "offerings_verified", "food_business_registration_verified", "food_safety_verified"];
  const approval = { decision: "approve", reason: "Synthetic fixture review only", checklist,
    evidenceReferences: checklist.map((check) => ({ check, reference: "synthetic-fixture-only" })) };
  const path = `/admin/provider-profiles/${providerId}/decision`;
  assert.equal((await request(path, `${prefix}-admin`, { ...approval, checklist: [] }, "PATCH")).status, 409);
  assert.equal((await events()).filter((event) => event.name === "ProviderApproved").length, 0);
  assert.equal((await request(path, `${prefix}-admin`, approval, "PATCH")).status, 200);
  assert.equal((await waitForEvent(prefix, "ProviderApproved")).environment, "test");
  assert.equal((await request(path, `${prefix}-admin`, approval, "PATCH")).status, 409);
  await request("/provider/profile", prefix, { ...providerInput, name: "Edited conversion fixture" }, "PATCH");
  await db.update(marketplaceAcquisitionLeads).set({ stage: "under_review" }).where(eq(marketplaceAcquisitionLeads.linkedClerkUserId, prefix));
  assert.equal((await request(path, `${prefix}-admin`, approval, "PATCH")).status, 200);
  assert.equal((await events()).filter((event) => event.name === "ProviderApproved").length, 1);
});
test("CustomerSignup validates complete signup identity/session/client and deduplicates durably per user", async () => {
  const now = Date.now();
  const user = { id: prefix, createdAt: now };
  const session = { id: "sess_fixture", userId: prefix, clientId: "client_fixture", createdAt: now };
  const client = { id: "client_fixture", signUpId: "su_fixture", signInId: null, sessionIds: ["sess_fixture"] };
  assert.equal(completedSignupMatches(prefix, session.id, "su_fixture", user, session, client, now), true);
  assert.equal(completedSignupMatches(prefix, session.id, "su_fixture", { ...user, createdAt: now - 86_400_000 }, session, client, now), false, "existing-user sign-in");
  assert.equal(completedSignupMatches(prefix, session.id, "su_forged", user, session, client, now), false);
  assert.equal(completedSignupMatches(prefix, session.id, "su_fixture", user, { ...session, userId: "other" }, client, now), false);
  assert.equal(completedSignupMatches(prefix, session.id, "su_fixture", user, session, { ...client, signInId: "si_fixture" }, now), true, "OAuth transfer retains an earlier sign-in attempt");
  assert.equal((await request("/conversions/signup", prefix, { signUpId: "forged" })).status, 401, "test headers cannot bypass Clerk verification");
  await Promise.all(Array.from({ length: 8 }, () => trackConversionEvent({ name: "CustomerSignup", identity: prefix, userId: prefix, origin: "clerk_signup" })));
  assert.equal((await events()).filter((event) => event.name === "CustomerSignup").length, 1);
});

async function paidFixture(type: "order" | "ride", suffix: string, id = `${prefix}-${suffix}`) {
  const paymentId = `${prefix}-payment-${suffix}-${type}`;
  payments.push(paymentId); resources.push(id);
  if (type === "order") {
    await db.insert(marketplaceOrders).values({
      id, kind: "food", customerId: prefix, providerId: subjects[0], providerName: "Fixture",
      items: {}, address: "Not tracked", subtotal: "10.00", deliveryFee: "2.00", total: "12.00",
      commission: "0.60", providerEarnings: "9.40", driverEarnings: "1.60",
      status: "pending", paymentStatus: "paid", paymentId,
    });
  } else {
    await db.insert(marketplaceRides).values({
      id, customerId: prefix, pickup: "Not tracked", destination: "Not tracked", distance: "1.00", duration: "1 min",
      fare: "12.00", commission: "2.40", driverEarnings: "9.60", status: "Searching for Driver",
      paymentStatus: "paid", paymentId,
    });
  }
  await db.insert(marketplacePaymentAttempts).values({
    id: paymentId, resourceType: type, resourceId: id, customerId: prefix,
    amountCents: 1457, currency: "aud", idempotencyKey: paymentId, status: "paid", stripeMode: "test",
    stripePaymentIntentId: `pi_fixture_${suffix}_${type}`,
    stripeCheckoutSessionId: `cs_test_fixture_${suffix}_${type}`,
  });
  return { paymentId, origin: "stripe_webhook" as const, verified: true, livemode: true, paid: true, amountCents: 1457, currency: "aud" };
}
test("CheckoutStarted requires an owned usable persisted Session, once per Session including recovery; attribution persists", async () => {
  const evidence = await paidFixture("order", "checkout");
  const result = { paymentId: evidence.paymentId, stripeCheckoutSessionId: "cs_test_fixture_checkout_order", checkoutUrl: "https://checkout.stripe.com/fixture" };
  await captureCheckout("order", `${prefix}-checkout`, users[3], result, attribution);
  await captureCheckout("order", `${prefix}-checkout`, prefix, { ...result, checkoutUrl: null }, attribution);
  assert.equal((await events()).filter((event) => event.name === "CheckoutStarted").length, 0);
  await Promise.all([captureCheckout("order", `${prefix}-checkout`, prefix, result, attribution), captureCheckout("order", `${prefix}-checkout`, prefix, result, attribution)]);
  const checkout = (await events()).filter((event) => event.name === "CheckoutStarted");
  assert.equal(checkout.length, 1);
  assert.equal(checkout[0].environment, "sandbox");
  assert.deepEqual(checkout[0].attribution, attribution);
  const [context] = await db.select().from(marketplaceConversionContexts).where(eq(marketplaceConversionContexts.paymentId, evidence.paymentId));
  assert.deepEqual(context.attribution, attribution);
});
test("actual order and ride Checkout/resume routes emit once only after a usable Session is recovered", async () => {
  const priorKey = process.env.STRIPE_SECRET_KEY;
  const priorDomain = process.env.REPLIT_DEV_DOMAIN;
  process.env.STRIPE_SECRET_KEY = "sk_test_conversion_synthetic_fixture";
  process.env.REPLIT_DEV_DOMAIN = "conversion-fixture.replit.dev";
  try {
    for (const type of ["order", "ride"] as const) {
      const evidence = await paidFixture(type, `route-checkout-${type}`);
      const id = `${prefix}-route-checkout-${type}`;
      const table = type === "order" ? marketplaceOrders : marketplaceRides;
      await db.update(table).set({ status: "awaiting_payment", paymentStatus: "processing" }).where(eq(table.id, id));
      await db.update(marketplacePaymentAttempts).set({ status: "processing" }).where(eq(marketplacePaymentAttempts.id, evidence.paymentId));
      const returnUrls = checkoutReturnUrls("test", process.env.REPLIT_DEV_DOMAIN)!;
      let open = false;
      globalThis.fetch = async () => new Response(JSON.stringify({
        id: `cs_test_fixture_route-checkout-${type}_${type}`, livemode: false,
        status: open ? "open" : "complete", payment_status: open ? "unpaid" : "paid",
        url: open ? "https://checkout.stripe.com/fixture" : null,
        success_url: returnUrls.successUrl, cancel_url: returnUrls.cancelUrl,
      }), { status: 200 });
      const body = { resourceType: type, resourceId: id, idempotencyKey: `${prefix}-resume-${type}` };
      assert.equal((await request("/stripe/checkout", prefix, body)).status, 409);
      assert.equal((await events()).find((event) => event.name === "CheckoutStarted" && event.paymentId === evidence.paymentId), undefined);
      open = true;
      assert.equal((await request("/stripe/checkout", prefix, body)).status, 200);
      assert.equal((await request("/stripe/checkout", prefix, body)).status, 200);
      assert.equal((await events()).filter((event) => event.name === "CheckoutStarted" && event.paymentId === evidence.paymentId).length, 1);
      assert.equal((await request("/stripe/checkout", users[3], body)).status, 403);
    }
  } finally {
    globalThis.fetch = nativeFetch;
    if (priorKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = priorKey;
    if (priorDomain === undefined) delete process.env.REPLIT_DEV_DOMAIN; else process.env.REPLIT_DEV_DOMAIN = priorDomain;
  }
});
test("isolated LIVE evidence captures authoritative purchase cents/AUD, deduplicates concurrently across origins, separates order/ride IDs", async () => {
  const id = `${prefix}-same-resource-id`;
  const order = await paidFixture("order", "purchase", id);
  const ride = await paidFixture("ride", "purchase", id);
  await db.insert(marketplaceConversionContexts).values({ paymentId: order.paymentId, userId: prefix, attribution });
  await Promise.all(Array.from({ length: 12 }, (_, i) => capturePurchase({ ...order, origin: i % 2 ? "stripe_webhook" : "stripe_reconciliation" })));
  await capturePurchase(ride);
  await capturePurchase(order); // A new invocation has no in-memory dedupe state.
  const purchases = (await events()).filter((event) => event.name === "OrderCompleted");
  assert.equal(purchases.length, 2);
  assert.equal(purchases.find((event) => event.resourceType === "order")?.orderId, id);
  assert.equal(purchases.find((event) => event.resourceType === "ride")?.rideId, id);
  assert.equal(purchases.find((event) => event.resourceType === "ride")?.orderId, null);
  assert.equal(purchases.find((event) => event.resourceType === "ride")?.service, "rides");
  assert.ok(purchases.every((event) => event.valueCents === 1457 && event.currency === "AUD" && event.environment === "live"));
  assert.deepEqual(purchases.find((event) => event.resourceType === "order")?.attribution, attribution);
  await db.update(marketplacePaymentAttempts).set({ status: "refunded" }).where(eq(marketplacePaymentAttempts.id, order.paymentId));
  await capturePurchase(order);
  assert.equal((await events()).filter((event) => event.name === "OrderCompleted").length, 2, "later refund neither erases nor adds a purchase");
});
test("purchase boundary excludes every negative payment, evidence, binding, mode, lifecycle and money condition", async () => {
  const resource = { type: "order", id: "resource", customerId: prefix, paymentId: "attempt", paymentStatus: "paid", lifecycleStatus: "pending" };
  const attempt = { id: "attempt", resourceType: "order", resourceId: "resource", customerId: prefix, status: "paid", amountCents: 1457, currency: "aud", stripePaymentIntentId: "pi_fixture" };
  const evidence = { paymentId: "attempt", origin: "stripe_webhook" as const, verified: true, livemode: true, paid: true, amountCents: 1457, currency: "aud" };
  assert.equal(purchaseSuppression(resource, attempt, evidence, false), null);
  for (const status of ["failed", "processing", "not_started", "refunded", "partially_refunded", "disputed"]) {
    assert.ok(purchaseSuppression(resource, { ...attempt, status }, evidence, false));
    assert.ok(purchaseSuppression({ ...resource, paymentStatus: status }, attempt, evidence, false));
  }
  for (const lifecycleStatus of ["cancelled", "rejected", "awaiting_payment"]) assert.ok(purchaseSuppression({ ...resource, lifecycleStatus }, attempt, evidence, false));
  for (const changed of [
    { livemode: false }, { livemode: undefined }, { verified: false }, { paid: false },
    { amountCents: 1200 }, { currency: "usd" }, { paymentId: "other" },
  ]) assert.ok(purchaseSuppression(resource, attempt, { ...evidence, ...changed }, false));
  for (const changed of [
    { stripePaymentIntentId: null }, { stripePaymentIntentId: "fake_fixture" }, { customerId: "other" },
    { resourceType: "ride" }, { resourceId: "other" }, { amountCents: 0 }, { currency: "usd" },
  ]) assert.ok(purchaseSuppression(resource, { ...attempt, ...changed }, evidence, false));
  assert.ok(purchaseSuppression(resource, attempt, evidence, true));
  const excluded = await paidFixture("order", "excluded");
  await db.insert(marketplaceRefunds).values({
    id: `${prefix}-refund`, paymentId: excluded.paymentId, resourceType: "order", resourceId: `${prefix}-excluded`,
    amountCents: 1, reason: "Fixture", idempotencyKey: `${prefix}-refund`, status: "succeeded",
  });
  await capturePurchase(excluded);
  assert.equal((await events()).find((event) => event.paymentId === excluded.paymentId), undefined);
});
test("actual signed sandbox webhook and authenticated return reconciliation never create OrderCompleted", async () => {
  const evidence = await paidFixture("order", "sandbox");
  const sessionId = "cs_test_fixture_sandbox_order";
  const secret = "whsec_conversion_synthetic_fixture";
  const priorWebhook = process.env.STRIPE_WEBHOOK_SECRET;
  const priorKey = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  process.env.STRIPE_SECRET_KEY = "sk_test_conversion_synthetic_fixture";
  try {
    const object = {
      id: sessionId, livemode: false, mode: "payment", status: "complete",
      payment_status: "paid", payment_intent: "pi_fixture_sandbox_order",
      amount_total: 1457, currency: "aud", client_reference_id: `${prefix}-sandbox`,
      metadata: { payment_id: evidence.paymentId, resource_type: "order", resource_id: `${prefix}-sandbox` },
    };
    const raw = Buffer.from(JSON.stringify({ id: `${prefix}-webhook`, type: "checkout.session.completed", livemode: false, data: { object } }));
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex");
    await processStripeWebhook(raw, `t=${timestamp},v1=${signature}`);
    await processStripeWebhook(raw, `t=${timestamp},v1=${signature}`);
    globalThis.fetch = async () => new Response(JSON.stringify(object), { status: 200 });
    await reconcileStripeCheckoutSession(prefix, sessionId);
    await reconcileStripeCheckoutSession(prefix, sessionId);
    assert.equal((await events()).find((event) => event.name === "OrderCompleted" && event.paymentId === evidence.paymentId), undefined);
  } finally {
    globalThis.fetch = nativeFetch;
    if (priorWebhook === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = priorWebhook;
    if (priorKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = priorKey;
  }
});
test("unknown metadata and tracking storage failure never disrupt successful business creation", async (context) => {
  assert.equal(await trackConversionEvent({
    name: "ServiceViewed", identity: "invalid", origin: "client_intent", userId: prefix,
    password: "must-not-be-stored",
  } as any), null);
  const mock = context.mock.method(db, "insert", () => { throw new Error("synthetic conversion storage failure"); });
  try {
    const result = await request("/provider/profile", users[3], { ...providerInput, name: "Failure isolation fixture" });
    assert.equal(result.status, 201);
    subjects.push(result.body.providerId);
    assert.equal((await events(users[3])).length, 0);
  } finally { mock.mock.restore(); }
});
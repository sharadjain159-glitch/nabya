import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { and, eq, like } from "drizzle-orm";
import app from "../src/app";
import {
  db,
  marketplaceOrders,
  marketplacePaymentAttempts,
  marketplacePaymentEvents,
  marketplacePaymentReviewFlags,
  pool,
} from "@workspace/db";
import { processStripeWebhook, reconcileStripeCheckoutSession } from "../src/lib/stripe-connect";
import { scanForOrphanedPaidAttempts } from "../src/lib/orphaned-payments";

// B2: money captured with no live order behind it must raise an admin review
// flag instead of silently sitting on a "paid" attempt.
const run = `b2-${randomUUID().slice(0, 8)}`;
const customerId = `${run}-customer`;
const secret = "whsec_orphan_test_only";
let server: Server;
let baseUrl: string;
let priorSecret: string | undefined;
let priorKey: string | undefined;
let priorFetch: typeof fetch;

before(async () => {
  priorSecret = process.env.STRIPE_WEBHOOK_SECRET;
  priorKey = process.env.STRIPE_SECRET_KEY;
  priorFetch = globalThis.fetch;
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  process.env.STRIPE_SECRET_KEY = "sk_test_orphan_synthetic_fixture";
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  globalThis.fetch = priorFetch;
  if (priorSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
  else process.env.STRIPE_WEBHOOK_SECRET = priorSecret;
  if (priorKey === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = priorKey;
  await db.delete(marketplacePaymentReviewFlags).where(like(marketplacePaymentReviewFlags.paymentId, `${run}%`));
  await db.delete(marketplacePaymentEvents).where(like(marketplacePaymentEvents.paymentId, `${run}%`));
  await db.delete(marketplacePaymentAttempts).where(like(marketplacePaymentAttempts.id, `${run}%`));
  await db.delete(marketplaceOrders).where(like(marketplaceOrders.id, `${run}%`));
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
});

const orderRow = (id: string, extra: Partial<typeof marketplaceOrders.$inferInsert> = {}) => ({
  id, kind: "food", customerId, providerId: `${run}-provider`, providerName: "Orphan test provider",
  items: { items: [{ id: "item", name: "Item", price: 10, quantity: 1 }] },
  address: "Orphan test address", subtotal: "10.00", deliveryFee: "2.00", total: "12.00",
  commission: "0.60", providerEarnings: "9.40", driverEarnings: "1.60",
  status: "awaiting_payment", paymentStatus: "processing", ...extra,
});

const attemptRow = (id: string, orderId: string, extra: Partial<typeof marketplacePaymentAttempts.$inferInsert> = {}) => ({
  id, resourceType: "order", resourceId: orderId, customerId, amountCents: 1310, currency: "aud",
  idempotencyKey: `stripe:${id}`, stripeMode: "test", status: "processing",
  stripeCheckoutSessionId: `cs_test_${id}`, ...extra,
});

const completed = async (attemptId: string, orderId: string, eventId: string) => {
  const rawBody = Buffer.from(JSON.stringify({
    id: eventId, type: "checkout.session.completed", livemode: false,
    data: { object: {
      id: `cs_test_${attemptId}`, livemode: false, amount_total: 1310, currency: "aud",
      payment_status: "paid",
      metadata: { payment_id: attemptId, resource_type: "order", resource_id: orderId },
    } },
  }));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${timestamp}.${rawBody.toString("utf8")}`).digest("hex");
  return processStripeWebhook(rawBody, `t=${timestamp},v1=${signature}`);
};

const flagsFor = (paymentId: string) =>
  db.select().from(marketplacePaymentReviewFlags).where(eq(marketplacePaymentReviewFlags.paymentId, paymentId));

test("a payment that supersedes nothing activates its order and raises no flag", async () => {
  const orderId = `${run}-ok-order`, attemptId = `${run}-ok-pay`;
  await db.insert(marketplaceOrders).values(orderRow(orderId, { paymentId: attemptId }));
  await db.insert(marketplacePaymentAttempts).values(attemptRow(attemptId, orderId));
  await completed(attemptId, orderId, `evt_${run}_ok`);
  const [order] = await db.select().from(marketplaceOrders).where(eq(marketplaceOrders.id, orderId));
  assert.equal(order.paymentStatus, "paid");
  assert.equal(order.status, "pending");
  assert.deepEqual(await flagsFor(attemptId), []);
});

test("a webhook paying a superseded attempt flags it for refund review and does not touch the order", async () => {
  const orderId = `${run}-sup-order`, oldId = `${run}-sup-old`, newId = `${run}-sup-new`;
  await db.insert(marketplaceOrders).values(orderRow(orderId, { paymentId: newId }));
  await db.insert(marketplacePaymentAttempts).values([
    attemptRow(oldId, orderId, { status: "failed", failureCode: "checkout_session_expired" }),
    attemptRow(newId, orderId),
  ]);
  await completed(oldId, orderId, `evt_${run}_sup`);
  const [old] = await db.select().from(marketplacePaymentAttempts).where(eq(marketplacePaymentAttempts.id, oldId));
  assert.equal(old.status, "paid", "the money really was captured");
  const [order] = await db.select().from(marketplaceOrders).where(eq(marketplaceOrders.id, orderId));
  assert.equal(order.status, "awaiting_payment");
  assert.equal(order.paymentId, newId);
  const flags = await flagsFor(oldId);
  assert.equal(flags.length, 1);
  assert.equal(flags[0]!.reason, "payment_superseded");
  assert.equal(flags[0]!.status, "open");
  assert.equal(flags[0]!.resourceId, orderId);
  // A replay of the same event, or a rescan, never duplicates the flag.
  await completed(oldId, orderId, `evt_${run}_sup`);
  await scanForOrphanedPaidAttempts();
  assert.equal((await flagsFor(oldId)).length, 1);
});

test("a webhook paying an attempt whose order was cancelled flags it", async () => {
  const orderId = `${run}-can-order`, attemptId = `${run}-can-pay`;
  await db.insert(marketplaceOrders).values(orderRow(orderId, { paymentId: attemptId, status: "cancelled" }));
  await db.insert(marketplacePaymentAttempts).values(attemptRow(attemptId, orderId));
  await completed(attemptId, orderId, `evt_${run}_can`);
  const flags = await flagsFor(attemptId);
  assert.deepEqual(flags.map((f) => f.reason), ["resource_not_awaiting_payment"]);
});

test("API reconciliation of a paid Session whose order moved on is flagged too", async () => {
  const orderId = `${run}-rec-order`, oldId = `${run}-rec-old`, newId = `${run}-rec-new`;
  await db.insert(marketplaceOrders).values(orderRow(orderId, { paymentId: newId }));
  await db.insert(marketplacePaymentAttempts).values([
    attemptRow(oldId, orderId, { status: "failed" }),
    attemptRow(newId, orderId),
  ]);
  const sessionId = `cs_test_${run.replace(/-/g, "_")}_rec`;
  await db.update(marketplacePaymentAttempts)
    .set({ stripeCheckoutSessionId: sessionId })
    .where(eq(marketplacePaymentAttempts.id, oldId));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `https://api.stripe.com/v1/checkout/sessions/${sessionId}`) {
      return new Response(JSON.stringify({
        id: sessionId, livemode: false, mode: "payment", status: "complete", payment_status: "paid",
        client_reference_id: orderId, amount_total: 1310, currency: "aud",
        payment_intent: `pi_${oldId}`,
        metadata: { payment_id: oldId, resource_type: "order", resource_id: orderId },
      }), { status: 200 });
    }
    return priorFetch(input, init);
  }) as typeof fetch;
  await reconcileStripeCheckoutSession(customerId, sessionId);
  assert.deepEqual((await flagsFor(oldId)).map((f) => f.reason), ["payment_superseded"]);
});

test("scan finds historical paid attempts with no linked order, ignores linked ones", async () => {
  const linkedOrder = `${run}-scan-linked`, linkedPay = `${run}-scan-linked-pay`;
  const strayOrder = `${run}-scan-stray`, strayPay = `${run}-scan-stray-pay`;
  const missingPay = `${run}-scan-missing-pay`;
  await db.insert(marketplaceOrders).values([
    orderRow(linkedOrder, { paymentId: linkedPay, paymentStatus: "paid", status: "pending" }),
    orderRow(strayOrder, { paymentId: `${run}-other`, paymentStatus: "paid", status: "pending" }),
  ]);
  const paid = { status: "paid", stripePaymentIntentId: "pi_x", captureStatus: "succeeded" };
  await db.insert(marketplacePaymentAttempts).values([
    attemptRow(linkedPay, linkedOrder, { ...paid, stripeCheckoutSessionId: null }),
    attemptRow(strayPay, strayOrder, { ...paid, stripeCheckoutSessionId: null }),
    attemptRow(missingPay, `${run}-no-such-order`, { ...paid, stripeCheckoutSessionId: null }),
    attemptRow(`${run}-scan-unpaid`, strayOrder, { status: "failed", stripeCheckoutSessionId: null }),
  ]);
  const result = await scanForOrphanedPaidAttempts();
  assert.ok(result.flagged.includes(strayPay));
  assert.ok(result.flagged.includes(missingPay));
  assert.equal(result.flagged.includes(linkedPay), false);
  assert.equal(result.flagged.includes(`${run}-scan-unpaid`), false);
  assert.deepEqual((await flagsFor(strayPay)).map((f) => f.reason), ["payment_superseded"]);
  assert.deepEqual((await flagsFor(missingPay)).map((f) => f.reason), ["resource_missing"]);
  assert.equal((await scanForOrphanedPaidAttempts()).flagged.includes(strayPay), false, "second scan is a no-op for it");
});

test("admin routes list open flags and resolve them; non-admins are refused", async () => {
  const orderId = `${run}-adm-order`, attemptId = `${run}-adm-pay`;
  await db.insert(marketplaceOrders).values(orderRow(orderId, { paymentId: `${run}-adm-other` }));
  await db.insert(marketplacePaymentAttempts).values(attemptRow(attemptId, orderId, {
    status: "paid", stripePaymentIntentId: "pi_adm", captureStatus: "succeeded", stripeCheckoutSessionId: null,
  }));
  const admin = { "x-test-user-id": `${run}-admin`, "x-test-role": "admin", "content-type": "application/json" };
  const customer = { "x-test-user-id": customerId, "x-test-role": "customer", "content-type": "application/json" };

  assert.equal((await fetch(`${baseUrl}/api/admin/payments/review-flags`)).status, 401);
  assert.ok([403, 404].includes((await fetch(`${baseUrl}/api/admin/payments/review-flags`, { headers: customer })).status));
  assert.ok([403, 404].includes((await fetch(`${baseUrl}/api/admin/payments/review-flags/scan`, { method: "POST", headers: customer })).status));

  const scan = await fetch(`${baseUrl}/api/admin/payments/review-flags/scan`, { method: "POST", headers: admin });
  assert.equal(scan.status, 200);
  const listed = await fetch(`${baseUrl}/api/admin/payments/review-flags`, { headers: admin });
  assert.equal(listed.status, 200);
  const body = (await listed.json()) as { flags: { id: string; paymentId: string; status: string; reason: string }[] };
  const flag = body.flags.find((f) => f.paymentId === attemptId);
  assert.ok(flag, "flag is listed");
  assert.equal(flag.status, "open");

  const bad = await fetch(`${baseUrl}/api/admin/payments/review-flags/${flag.id}/resolve`, {
    method: "POST", headers: admin, body: JSON.stringify({}),
  });
  assert.equal(bad.status, 400, "a resolution note is required");
  const resolved = await fetch(`${baseUrl}/api/admin/payments/review-flags/${flag.id}/resolve`, {
    method: "POST", headers: admin, body: JSON.stringify({ note: "Refunded in the Stripe TEST dashboard" }),
  });
  assert.equal(resolved.status, 200);
  const [row] = await db.select().from(marketplacePaymentReviewFlags)
    .where(and(eq(marketplacePaymentReviewFlags.id, flag.id)));
  assert.equal(row!.status, "resolved");
  assert.equal(row!.resolvedBy, `${run}-admin`);
  assert.match(row!.resolutionNote ?? "", /Refunded/);
  const open = await fetch(`${baseUrl}/api/admin/payments/review-flags`, { headers: admin });
  const openBody = (await open.json()) as { flags: { paymentId: string }[] };
  assert.equal(openBody.flags.some((f) => f.paymentId === attemptId), false, "resolved flags leave the open list");
  // A rescan must not reopen a resolved flag.
  await scanForOrphanedPaidAttempts();
  const [again] = await db.select().from(marketplacePaymentReviewFlags).where(eq(marketplacePaymentReviewFlags.id, flag.id));
  assert.equal(again!.status, "resolved");
});

test("review SQL for the flag table is additive, guarded and listed as pending", async () => {
  const { readFileSync } = await import("node:fs");
  const root = new URL("../../../docs/migrations/", import.meta.url);
  const sql = readFileSync(new URL("b2-payment-review-flags-review-only.sql", root), "utf8");
  const executable = sql.replace(/--[^\n]*/g, "");
  assert.match(sql, /REVIEW ONLY/);
  assert.doesNotMatch(executable, /\b(?:DROP|TRUNCATE|DELETE|UPDATE|ALTER)\b/i);
  assert.match(executable, /RAISE EXCEPTION/);
  assert.match(executable, /CREATE TABLE public\."marketplace_payment_review_flags"/);
  assert.match(executable, /CREATE UNIQUE INDEX "marketplace_payment_review_flags_payment_reason_uidx"/);
  assert.match(readFileSync(new URL("MIGRATIONS_PENDING.md", root), "utf8"), /b2-payment-review-flags-review-only\.sql/);
});

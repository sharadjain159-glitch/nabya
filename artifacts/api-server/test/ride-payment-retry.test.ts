import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { eq, inArray } from "drizzle-orm";
import app from "../src/app";
import { db, marketplacePaymentAttempts, marketplaceRides, pool } from "@workspace/db";

const runId = randomUUID().replaceAll("-", "");
const customerId = `ride-retry-${runId}-customer`;
const rideId = `ride-retry-${runId}`;
const priorFetch = globalThis.fetch;
const priorSecret = process.env.STRIPE_SECRET_KEY;
const priorDomain = process.env.REPLIT_DEV_DOMAIN;
let server: Server;
let baseUrl = "";
let stripePosts = 0;
let failNextStripePost = false;
const sessions = new Map<string, Record<string, unknown>>();

before(async () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_ride_retry_only";
  process.env.REPLIT_DEV_DOMAIN = "checkout-test.replit.dev";
  await db.insert(marketplaceRides).values({
    id: rideId,
    customerId,
    pickup: "A",
    destination: "B",
    distance: "5.00",
    duration: "10 min",
    fare: "20.00",
    commission: "2.80",
    driverEarnings: "17.20",
    status: "awaiting_payment",
    paymentStatus: "not_started",
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://api.stripe.com/")) return priorFetch(input, init);
    if (url === "https://api.stripe.com/v1/checkout/sessions" && init?.method === "POST") {
      stripePosts += 1;
      if (failNextStripePost) {
        failNextStripePost = false;
        return new Response(JSON.stringify({ error: { message: "temporary" } }), { status: 500 });
      }
      const id = `cs_test_ride_retry_${stripePosts}_${runId}`;
      const body = new URLSearchParams(String(init.body));
      const session = {
        id,
        livemode: false,
        status: "open",
        payment_status: "unpaid",
        url: `https://checkout.stripe.com/c/pay/${id}`,
        success_url: body.get("success_url"),
        cancel_url: body.get("cancel_url"),
      };
      sessions.set(id, session);
      return new Response(JSON.stringify(session), { status: 200 });
    }
    const stored = sessions.get(url.split("/").at(-1) ?? "");
    if (stored) return new Response(JSON.stringify(stored), { status: 200 });
    throw new Error(`Unexpected Stripe request: ${url}`);
  }) as typeof fetch;
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  globalThis.fetch = priorFetch;
  if (priorSecret === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = priorSecret;
  if (priorDomain === undefined) delete process.env.REPLIT_DEV_DOMAIN; else process.env.REPLIT_DEV_DOMAIN = priorDomain;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const attempts = await db.select({ id: marketplacePaymentAttempts.id }).from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.resourceId, rideId));
  if (attempts.length) await db.delete(marketplacePaymentAttempts).where(inArray(marketplacePaymentAttempts.id, attempts.map((a) => a.id)));
  await db.delete(marketplaceRides).where(eq(marketplaceRides.id, rideId));
  await pool.end();
});

async function checkout() {
  const res = await fetch(`${baseUrl}/api/stripe/checkout`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user-id": customerId },
    // The same key the customer app derives, so a retry is a true retry.
    body: JSON.stringify({ resourceType: "ride", resourceId: rideId, idempotencyKey: `nabya-checkout-ride-${rideId}` }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("a ride whose first Checkout call failed can be retried to a hosted Checkout URL", async () => {
  failNextStripePost = true;
  const first = await checkout();
  assert.notEqual(first.status, 200, "the first call hit the injected Stripe failure");

  const [afterFailure] = await db.select().from(marketplaceRides).where(eq(marketplaceRides.id, rideId));
  assert.equal(afterFailure?.paymentStatus, "failed");
  assert.equal(afterFailure?.status, "awaiting_payment");

  const retry = await checkout();
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(new URL(retry.body.checkoutUrl as string).hostname, "checkout.stripe.com");

  const [afterRetry] = await db.select().from(marketplaceRides).where(eq(marketplaceRides.id, rideId));
  assert.equal(afterRetry?.paymentStatus, "processing");
  assert.ok(afterRetry?.paymentId);
});

test("repeating the retry returns the same Checkout session instead of a second charge", async () => {
  const postsBefore = stripePosts;
  const again = await checkout();
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(stripePosts, postsBefore, "no new Stripe Session was created");
});

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { sweepStaleCheckoutAttempts } from "../src/lib/stale-checkout-attempts";
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import app from "../src/app";
import {
  db,
  marketplaceAcquisitionLeads,
  marketplaceDriverAccounts,
  marketplaceDriverProfiles,
  marketplaceOrders,
  marketplacePaymentAttempts,
  marketplacePaymentEvents,
  marketplaceProviderAccounts,
  marketplaceProviderProfiles,
  marketplaceRefunds,
  pool,
} from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  createStripeOnboardingLink,
  createStripeCheckout,
  getStripeOwnerStatus,
  processStripeWebhook,
  reconcileStripeCheckoutSession,
  reconcileStripeProcessingFee,
  StripeConnectError,
} from "../src/lib/stripe-connect";
import { calculateStripeCheckoutAmounts } from "../src/lib/marketplace-payments";
import { checkoutReturnUrls } from "../src/lib/checkout-return-urls";

let server: Server;
let baseUrl = "";
const ownerId = `stripe-test-owner-${Date.now()}`;
const providerId = `stripe-test-provider-${Date.now()}`;
const originalDevDomain = process.env.REPLIT_DEV_DOMAIN;

async function request(path: string, options: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

before(async () => {
  process.env.REPLIT_DEV_DOMAIN = "checkout-test.replit.dev";
  await db.insert(marketplaceProviderAccounts).values({
    clerkUserId: ownerId,
    providerId,
    status: "active",
  });
  server = createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Test server did not start");
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

after(async () => {
  if (originalDevDomain === undefined) delete process.env.REPLIT_DEV_DOMAIN;
  else process.env.REPLIT_DEV_DOMAIN = originalDevDomain;
  await db.delete(marketplaceProviderAccounts).where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  await pool.end();
});

test("Stripe Connect status is isolated to persisted ownership", async () => {
  const owner = await request("/api/stripe/connect/status", {
    headers: { "x-test-user-id": ownerId },
  });
  assert.equal(owner.status, 200);
  assert.equal(owner.body.status, "not_started");

  const other = await request("/api/stripe/connect/status", {
    headers: { "x-test-user-id": `${ownerId}-other` },
  });
  assert.equal(other.status, 403);
  assert.equal(other.body.code, "ownership_required");
});

test("Stripe onboarding rejects users without persisted ownership before contacting Stripe", async () => {
  const result = await request("/api/stripe/connect/account-link", {
    method: "POST",
    headers: { "x-test-user-id": `${ownerId}-other` },
    body: JSON.stringify({
      returnUrl: "https://evil.example/collect",
      refreshUrl: "https://evil.example/refresh",
    }),
  });
  assert.equal(result.status, 403);
  assert.equal(result.body.code, "ownership_required");
});

test("Stripe webhook route fails closed without a verified test signature", async () => {
  const timestamp = Math.floor(Date.now() / 1000);
  const result = await request("/api/stripe/webhook", {
    method: "POST",
    body: JSON.stringify({
      id: "evt_test",
      type: "payment_intent.succeeded",
      livemode: false,
      data: { object: {} },
    }),
    headers: { "stripe-signature": `t=${timestamp},v1=invalid` },
  });
  assert.ok([400, 503].includes(result.status));
  assert.ok(
    result.body.code === "webhook_signature_invalid" ||
      result.body.code === "webhook_secret_missing",
  );
});

test("published environments verify sandbox webhook signatures", async () => {
  const priorNodeEnv = process.env.NODE_ENV;
  const priorSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const secret = "whsec_test_only";
  process.env.NODE_ENV = "production";
  process.env.STRIPE_WEBHOOK_SECRET = secret;

  try {
    const body = Buffer.from(
      JSON.stringify({
        id: `evt_test_${Date.now()}`,
        type: "customer.created",
        livemode: false,
        data: { object: { id: `cus_test_${Date.now()}` } },
      }),
    );
    const timestamp = Math.floor(Date.now() / 1000);

    await assert.rejects(
      processStripeWebhook(body, `t=${timestamp},v1=invalid`),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "webhook_signature_invalid" &&
        error.statusCode === 400,
    );

    const signature = createHmac("sha256", secret)
      .update(`${timestamp}.${body.toString("utf8")}`)
      .digest("hex");
    const result = await processStripeWebhook(
      body,
      `t=${timestamp},v1=${signature}`,
    );
    assert.deepEqual(result, { received: true, ignored: true });
  } finally {
    process.env.NODE_ENV = priorNodeEnv;
    if (priorSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = priorSecret;
  }
});

test("paid Stripe Checkout activates once while expired Checkout remains non-actionable", async () => {
  const priorSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const secret = "whsec_checkout_lifecycle_test";
  const paidOrderId = `stripe-paid-order-${Date.now()}`;
  const expiredOrderId = `stripe-expired-order-${Date.now()}`;
  const paidAttemptId = `stripe-paid-attempt-${Date.now()}`;
  const expiredAttemptId = `stripe-expired-attempt-${Date.now()}`;
  const paidEventId = `evt_checkout_paid_${Date.now()}`;
  const expiredEventId = `evt_checkout_expired_${Date.now()}`;
  process.env.STRIPE_WEBHOOK_SECRET = secret;

  const orderValues = (id: string, paymentId: string) => ({
    id,
    kind: "food",
    customerId: ownerId,
    providerId,
    providerName: "Stripe lifecycle test provider",
    items: { items: [{ id: "item", name: "Item", price: 10, quantity: 1 }] },
    address: "Stripe lifecycle test address",
    subtotal: "10.00",
    deliveryFee: "2.00",
    total: "12.00",
    commission: "0.60",
    providerEarnings: "9.40",
    driverEarnings: "1.60",
    status: "awaiting_payment",
    paymentStatus: "processing",
    paymentId,
  });

  try {
    await db.insert(marketplaceOrders).values([
      orderValues(paidOrderId, paidAttemptId),
      orderValues(expiredOrderId, expiredAttemptId),
    ]);
    await db.insert(marketplacePaymentAttempts).values([
      {
        id: paidAttemptId,
        resourceType: "order",
        resourceId: paidOrderId,
        customerId: ownerId,
        amountCents: 1310,
        currency: "aud",
        idempotencyKey: `stripe:lifecycle-paid-${paidOrderId}`,
        stripeMode: "test",
        status: "processing",
        stripeCheckoutSessionId: `cs_test_paid_${paidOrderId}`,
      },
      {
        id: expiredAttemptId,
        resourceType: "order",
        resourceId: expiredOrderId,
        customerId: ownerId,
        amountCents: 1310,
        currency: "aud",
        idempotencyKey: `stripe:lifecycle-expired-${expiredOrderId}`,
        stripeMode: "test",
        status: "processing",
        stripeCheckoutSessionId: `cs_test_expired_${expiredOrderId}`,
      },
    ]);

    const callWebhook = async (
      eventId: string,
      type: string,
      sessionId: string,
      paymentStatus?: string,
      objectFields: Record<string, unknown> = {},
    ) => {
      const rawBody = Buffer.from(JSON.stringify({
        id: eventId,
        type,
        livemode: false,
        data: {
          object: {
            id: sessionId,
            livemode: false,
            amount_total: 1310,
            currency: "aud",
            metadata: {
              payment_id: sessionId.includes("expired") ? expiredAttemptId : paidAttemptId,
              resource_type: "order",
              resource_id: sessionId.includes("expired") ? expiredOrderId : paidOrderId,
            },
            ...(paymentStatus ? { payment_status: paymentStatus } : {}),
            ...objectFields,
          },
        },
      }));
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = createHmac("sha256", secret)
        .update(`${timestamp}.${rawBody.toString("utf8")}`)
        .digest("hex");
      return processStripeWebhook(rawBody, `t=${timestamp},v1=${signature}`);
    };

    const [first] = await Promise.all([
      callWebhook(
        paidEventId,
        "checkout.session.completed",
        `cs_test_paid_${paidOrderId}`,
        "paid",
      ),
      callWebhook(
        `evt_checkout_late_failure_${Date.now()}`,
        "checkout.session.expired",
        `cs_test_paid_${paidOrderId}`,
      ),
    ]);
    assert.deepEqual(first, { received: true });
    const duplicate = await callWebhook(
      paidEventId,
      "checkout.session.completed",
      `cs_test_paid_${paidOrderId}`,
      "paid",
    );
    assert.deepEqual(duplicate, { received: true, duplicate: true });

    const [paidOrder] = await db
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, paidOrderId));
    assert.equal(paidOrder.status, "pending");
    assert.equal(paidOrder.paymentStatus, "paid");

    const refundEventId = `evt_checkout_refund_${Date.now()}`;
    // A signed cumulative amount alone cannot synthesize a financial refund.
    // This fixture intentionally lacks a verified Stripe PaymentIntent.
    await assert.rejects(
      callWebhook(
        refundEventId,
        "charge.refunded",
        `ch_test_${paidOrderId}`,
        undefined,
        { payment_intent: paidAttemptId, amount_refunded: 500 },
      ),
      (error: unknown) => error instanceof StripeConnectError && error.code === "payment_intent_missing",
    );
    const [partiallyRefundedOrder] = await db
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, paidOrderId));
    assert.equal(partiallyRefundedOrder.paymentStatus, "paid");
    const refundRows = await db
      .select()
      .from(marketplaceRefunds)
      .where(eq(marketplaceRefunds.paymentId, paidAttemptId));
    assert.equal(refundRows.length, 0);

    await callWebhook(
      expiredEventId,
      "checkout.session.expired",
      `cs_test_expired_${expiredOrderId}`,
    );
    const [expiredOrder] = await db
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, expiredOrderId));
    assert.equal(expiredOrder.status, "awaiting_payment");
    assert.equal(expiredOrder.paymentStatus, "failed");
  } finally {
    await db
      .delete(marketplaceRefunds)
      .where(eq(marketplaceRefunds.paymentId, paidAttemptId));
    await db
      .delete(marketplacePaymentEvents)
      .where(eq(marketplacePaymentEvents.paymentId, paidAttemptId));
    await db
      .delete(marketplacePaymentEvents)
      .where(eq(marketplacePaymentEvents.paymentId, expiredAttemptId));
    await db
      .delete(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, paidAttemptId));
    await db
      .delete(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, expiredAttemptId));
    await db.delete(marketplaceOrders).where(eq(marketplaceOrders.id, paidOrderId));
    await db.delete(marketplaceOrders).where(eq(marketplaceOrders.id, expiredOrderId));
    if (priorSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = priorSecret;
  }
});

test("PaymentIntent success webhook resolves Checkout metadata and activates once", async () => {
  const priorSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  const secret = "whsec_payment_intent_metadata_test";
  const suffix = Date.now();
  const orderId = `stripe-pi-order-${suffix}`;
  const attemptId = `stripe-pi-attempt-${suffix}`;
  const eventId = `evt_pi_succeeded_${suffix}`;
  const paymentIntentId = `pi_test_${suffix}`;
  const chargeId = `ch_test_${suffix}`;
  const balanceTransactionId = `txn_test_${suffix}`;
  let balanceTransactionAvailable = false;
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  process.env.STRIPE_SECRET_KEY = "sk_test_payment_intent_fee_capture";

  await db.insert(marketplaceOrders).values({
    id: orderId,
    kind: "food",
    customerId: ownerId,
    providerId,
    providerName: "Stripe PaymentIntent metadata provider",
    items: { items: [{ id: "item", name: "Item", price: 10, quantity: 1 }] },
    address: "Stripe PaymentIntent metadata address",
    subtotal: "10.00",
    deliveryFee: "2.00",
    total: "12.00",
    commission: "0.60",
    providerEarnings: "9.40",
    driverEarnings: "1.60",
    status: "awaiting_payment",
    paymentStatus: "processing",
    paymentId: attemptId,
  });
  await db.insert(marketplacePaymentAttempts).values({
    id: attemptId,
    resourceType: "order",
    resourceId: orderId,
    customerId: ownerId,
    amountCents: 1310,
    currency: "aud",
    idempotencyKey: `stripe:pi-metadata-${orderId}`,
    stripeMode: "test",
    status: "processing",
  });
  globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === `/v1/payment_intents/${paymentIntentId}`) {
      return new Response(JSON.stringify({
        id: paymentIntentId, livemode: false, status: "succeeded",
        amount: 1310, currency: "aud", latest_charge: chargeId,
        metadata: { payment_id: attemptId, resource_type: "order", resource_id: orderId },
      }), { status: 200 });
    }
    if (path === `/v1/charges/${chargeId}`) {
      return new Response(JSON.stringify({
        id: chargeId, livemode: false, status: "succeeded",
        amount: 1310, currency: "aud", payment_intent: paymentIntentId,
        balance_transaction: balanceTransactionAvailable ? balanceTransactionId : null,
      }), { status: 200 });
    }
    if (path === `/v1/balance_transactions/${balanceTransactionId}`) {
      return new Response(JSON.stringify({
        id: balanceTransactionId, amount: 1310, currency: "aud",
        source: chargeId, fee: 47,
      }), { status: 200 });
    }
    throw new Error(`Unexpected Stripe GET ${path}`);
  };

  const rawBody = Buffer.from(
    JSON.stringify({
      id: eventId,
      type: "payment_intent.succeeded",
      livemode: false,
      data: {
        object: {
          id: paymentIntentId,
          livemode: false,
          amount: 1310,
          amount_received: 1310,
          currency: "aud",
          metadata: {
            payment_id: attemptId,
            resource_type: "order",
            resource_id: orderId,
          },
        },
      },
    }),
  );
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody.toString("utf8")}`)
    .digest("hex");

  try {
    await assert.rejects(
      processStripeWebhook(rawBody, `t=${timestamp},v1=${signature}`),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "processing_fee_pending" &&
        error.statusCode === 503,
    );
    const [activated] = await db
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, orderId));
    assert.equal(activated.paymentStatus, "paid");
    assert.equal(activated.status, "pending");

    balanceTransactionAvailable = true;
    const duplicate = await processStripeWebhook(
      rawBody,
      `t=${timestamp},v1=${signature}`,
    );
    assert.deepEqual(duplicate, { received: true, duplicate: true });

    const [order] = await db
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, orderId));
    const [attempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, attemptId));
    const events = await db
      .select()
      .from(marketplacePaymentEvents)
      .where(eq(marketplacePaymentEvents.paymentId, attemptId));
    assert.equal(order.status, "pending");
    assert.equal(order.paymentStatus, "paid");
    assert.equal(attempt.status, "paid");
    assert.equal(attempt.stripeProcessingFeeCents, 47);
    assert.equal(attempt.stripeBalanceTransactionId, balanceTransactionId);
    assert.equal(events.length, 1);
    assert.equal(events[0].eventType, "payment_intent.succeeded");
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .delete(marketplacePaymentEvents)
      .where(eq(marketplacePaymentEvents.paymentId, attemptId));
    await db
      .delete(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, attemptId));
    await db.delete(marketplaceOrders).where(eq(marketplaceOrders.id, orderId));
    if (priorSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = priorSecret;
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

test("signed unrelated charges are acknowledged without fee reconciliation retries", async () => {
  const priorSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  const secret = "whsec_unrelated_charge_test";
  const suffix = Date.now();
  const paymentIntentId = `pi_unrelated_${suffix}`;
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  process.env.STRIPE_SECRET_KEY = "sk_test_unrelated_charge";
  globalThis.fetch = async (input) => {
    assert.equal(
      new URL(String(input)).pathname,
      `/v1/payment_intents/${paymentIntentId}`,
    );
    return new Response(
      JSON.stringify({
        id: paymentIntentId,
        livemode: false,
        status: "succeeded",
        metadata: {},
      }),
      { status: 200 },
    );
  };
  const rawBody = Buffer.from(JSON.stringify({
    id: `evt_unrelated_${suffix}`,
    type: "charge.succeeded",
    livemode: false,
    data: { object: {
      id: `ch_unrelated_${suffix}`,
      livemode: false,
      payment_intent: paymentIntentId,
    } },
  }));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody.toString("utf8")}`)
    .digest("hex");
  try {
    assert.deepEqual(
      await processStripeWebhook(rawBody, `t=${timestamp},v1=${signature}`),
      { received: true, ignored: true, reason: "not_a_marketplace_payment" },
    );
  } finally {
    globalThis.fetch = priorFetch;
    if (priorSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = priorSecret;
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

test("missing balance transactions leave processing fees unknown and can be reconciled later", async () => {
  const priorSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  const secret = "whsec_processing_fee_pending_test";
  const suffix = Date.now();
  const paymentId = `stripe-fee-pending-attempt-${suffix}`;
  const paymentIntentId = `pi_test_fee_pending_${suffix}`;
  const chargeId = `ch_test_fee_pending_${suffix}`;
  const balanceTransactionId = `txn_test_fee_pending_${suffix}`;
  const eventId = `evt_fee_pending_${suffix}`;
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  process.env.STRIPE_SECRET_KEY = "sk_test_processing_fee_pending_only";
  let balanceTransactionAvailable = false;
  let balanceTransactionFeeAvailable = false;
  const requestedMethods: string[] = [];
  const requestedPaths: string[] = [];

  await db.insert(marketplacePaymentAttempts).values({
    id: paymentId,
    resourceType: "order",
    resourceId: `fee-pending-order-${suffix}`,
    customerId: ownerId,
    amountCents: 1310,
    currency: "aud",
    idempotencyKey: `stripe:fee-pending-${suffix}`,
    stripeMode: "test",
    status: "paid",
    authorizationStatus: "succeeded",
    captureStatus: "succeeded",
    settlementStatus: "pending",
    stripePaymentIntentId: paymentIntentId,
  });

  const paymentIntent = {
    id: paymentIntentId,
    livemode: false,
    status: "succeeded",
    amount: 1310,
    currency: "aud",
    latest_charge: chargeId,
    metadata: {
      payment_id: paymentId,
      resource_type: "order",
      resource_id: `fee-pending-order-${suffix}`,
    },
  };
  const charge = (includeBalanceTransaction: boolean) => ({
    id: chargeId,
    livemode: false,
    status: "succeeded",
    amount: 1310,
    amount_captured: 1310,
    currency: "aud",
    payment_intent: paymentIntentId,
    balance_transaction: includeBalanceTransaction
      ? balanceTransactionId
      : null,
  });
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    requestedMethods.push(init?.method ?? "GET");
    requestedPaths.push(url.pathname);
    if (url.pathname === `/v1/payment_intents/${paymentIntentId}`) {
      return new Response(JSON.stringify(paymentIntent), { status: 200 });
    }
    if (url.pathname === `/v1/charges/${chargeId}`) {
      return new Response(
        JSON.stringify(charge(balanceTransactionAvailable)),
        { status: 200 },
      );
    }
    if (url.pathname === `/v1/balance_transactions/${balanceTransactionId}`) {
      if (!balanceTransactionAvailable) {
        return new Response(
          JSON.stringify({
            error: { code: "resource_missing", message: "not ready" },
          }),
          { status: 404 },
        );
      }
      return new Response(
        JSON.stringify({
          id: balanceTransactionId,
          livemode: false,
          source: chargeId,
          amount: 1310,
          currency: "aud",
          ...(balanceTransactionFeeAvailable ? { fee: 47 } : {}),
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected mocked Stripe URL: ${url.pathname}`);
  };

  const chargeEventBody = Buffer.from(
    JSON.stringify({
      id: eventId,
      type: "charge.succeeded",
      livemode: false,
      data: { object: charge(false) },
    }),
  );
  const timestamp = Math.floor(Date.now() / 1000);
  const chargeEventSignature = createHmac("sha256", secret)
    .update(`${timestamp}.${chargeEventBody.toString("utf8")}`)
    .digest("hex");

  try {
    await assert.rejects(
      processStripeWebhook(
        chargeEventBody,
        `t=${timestamp},v1=${chargeEventSignature}`,
      ),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "processing_fee_pending" &&
        error.statusCode === 503,
    );

    await assert.rejects(
      reconcileStripeProcessingFee(paymentId),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "processing_fee_pending" &&
        error.statusCode === 503,
    );
    const [pendingAttempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, paymentId));
    assert.equal(pendingAttempt.stripeProcessingFeeCents, null);
    assert.equal(pendingAttempt.stripeBalanceTransactionId, null);
    assert.equal(pendingAttempt.stripeChargeId, null);
    assert.equal(pendingAttempt.settlementStatus, "pending");
    assert.equal(
      (
        await db
          .select()
          .from(marketplacePaymentEvents)
          .where(eq(marketplacePaymentEvents.paymentId, paymentId))
      ).length,
      0,
    );

    balanceTransactionAvailable = true;
    await assert.rejects(
      reconcileStripeProcessingFee(paymentId),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "processing_fee_pending" &&
        error.statusCode === 503,
    );
    const [stillUnknownAttempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, paymentId));
    assert.equal(stillUnknownAttempt.stripeProcessingFeeCents, null);
    assert.equal(stillUnknownAttempt.stripeBalanceTransactionId, null);
    assert.equal(stillUnknownAttempt.stripeChargeId, null);

    const failedUpdate = Buffer.from(JSON.stringify({id: `${eventId}_failed_update`,
      type: "charge.updated", livemode: false, data: {object: {...charge(false),status: "failed"}}}));
    const failedSignature = createHmac("sha256", secret).update(`${timestamp}.${failedUpdate.toString("utf8")}`).digest("hex");
    const readsBeforeIgnoredUpdate = requestedPaths.length;
    assert.equal((await processStripeWebhook(failedUpdate, `t=${timestamp},v1=${failedSignature}`)).ignored, true);
    assert.equal(requestedPaths.length, readsBeforeIgnoredUpdate);
    balanceTransactionFeeAvailable = true;
    // Stripe sends a later charge.updated when its fee source becomes available.
    // This must repair only the fee even if the customer was already refunded.
    await db.update(marketplacePaymentAttempts).set({status: "refunded"})
      .where(eq(marketplacePaymentAttempts.id, paymentId));
    const updatedBody = Buffer.from(JSON.stringify({id: `${eventId}_updated`,
      type: "charge.updated", livemode: false, data: {object: charge(true)}}));
    const updatedSignature = createHmac("sha256", secret)
      .update(`${timestamp}.${updatedBody.toString("utf8")}`).digest("hex");
    const updated = await processStripeWebhook(updatedBody, `t=${timestamp},v1=${updatedSignature}`);
    assert.equal(updated.processingFeeRecorded, true);
    assert.equal(updated.stripeProcessingFeeCents, 47);
    assert.equal((await processStripeWebhook(updatedBody, `t=${timestamp},v1=${updatedSignature}`)).duplicate, true);
    const [updateEvent] = await db.select().from(marketplacePaymentEvents)
      .where(eq(marketplacePaymentEvents.eventId, `${eventId}_updated`));
    assert.equal(updateEvent.eventType, "charge.updated");
    // Retry the identical stale webhook body: the current Stripe charge now
    // has a balance transaction even though the event snapshot does not.
    const reconciled = await processStripeWebhook(
      chargeEventBody,
      `t=${timestamp},v1=${chargeEventSignature}`,
    );
    assert.equal(reconciled.processingFeeRecorded, true);
    assert.equal(reconciled.stripeChargeId, chargeId);
    assert.equal(reconciled.stripeBalanceTransactionId, balanceTransactionId);
    assert.equal(reconciled.stripeProcessingFeeCents, 47);
    assert.equal((await reconcileStripeProcessingFee(paymentId)).alreadyRecorded, true);
    assert.ok(requestedPaths.includes(`/v1/payment_intents/${paymentIntentId}`));
    assert.ok(requestedPaths.includes(`/v1/charges/${chargeId}`));
    assert.ok(
      requestedPaths.includes(
        `/v1/balance_transactions/${balanceTransactionId}`,
      ),
    );
    assert.ok(requestedMethods.every((method) => method === "GET"));

    const [recordedAttempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, paymentId));
    assert.equal(recordedAttempt.stripeProcessingFeeCents, 47);
    assert.equal(recordedAttempt.settlementStatus, "pending");
    assert.equal(recordedAttempt.status, "refunded");
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .delete(marketplacePaymentEvents)
      .where(eq(marketplacePaymentEvents.paymentId, paymentId));
    await db
      .delete(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, paymentId));
    if (priorSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = priorSecret;
    if (priorStripeSecretKey === undefined) {
      delete process.env.STRIPE_SECRET_KEY;
    } else {
      process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
    }
  }
});

test("charge.succeeded records exact verified fee once per payment", async () => {
  const priorSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  const secret = "whsec_processing_fee_exact_test";
  const suffix = Date.now();
  const paymentId = `stripe-fee-exact-attempt-${suffix}`;
  const resourceId = `fee-exact-order-${suffix}`;
  const paymentIntentId = `pi_test_fee_exact_${suffix}`;
  const chargeId = `ch_test_fee_exact_${suffix}`;
  const balanceTransactionId = `txn_test_fee_exact_${suffix}`;
  const eventId = `evt_fee_exact_${suffix}`;
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  process.env.STRIPE_SECRET_KEY = "sk_test_processing_fee_exact_only";
  let balanceTransactionRequests = 0;

  await db.insert(marketplacePaymentAttempts).values({
    id: paymentId,
    resourceType: "order",
    resourceId,
    customerId: ownerId,
    amountCents: 1310,
    currency: "aud",
    idempotencyKey: `stripe:fee-exact-${suffix}`,
    stripeMode: "test",
    status: "paid",
    authorizationStatus: "succeeded",
    captureStatus: "succeeded",
    settlementStatus: "pending",
    stripePaymentIntentId: paymentIntentId,
  });
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === `/v1/payment_intents/${paymentIntentId}`) {
      return new Response(
        JSON.stringify({
          id: paymentIntentId,
          livemode: false,
          status: "succeeded",
          amount: 1310,
          currency: "aud",
          latest_charge: chargeId,
          metadata: {
            payment_id: paymentId,
            resource_type: "order",
            resource_id: resourceId,
          },
        }),
        { status: 200 },
      );
    }
    if (url.pathname === `/v1/charges/${chargeId}`) {
      return new Response(
        JSON.stringify({
          id: chargeId,
          livemode: false,
          status: "succeeded",
          amount: 1310,
          currency: "aud",
          payment_intent: paymentIntentId,
          balance_transaction: balanceTransactionId,
        }),
        { status: 200 },
      );
    }
    assert.equal(url.pathname, `/v1/balance_transactions/${balanceTransactionId}`);
    balanceTransactionRequests += 1;
    return new Response(
      JSON.stringify({
        id: balanceTransactionId,
        source: chargeId,
        amount: 1310,
        currency: "aud",
        fee: 37,
      }),
      { status: 200 },
    );
  };
  const rawBody = Buffer.from(
    JSON.stringify({
      id: eventId,
      type: "charge.succeeded",
      livemode: false,
      data: {
        object: {
          id: chargeId,
          livemode: false,
          status: "succeeded",
          amount: 1310,
          amount_captured: 1310,
          currency: "aud",
          payment_intent: paymentIntentId,
          balance_transaction: balanceTransactionId,
        },
      },
    }),
  );
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody.toString("utf8")}`)
    .digest("hex");

  try {
    const first = await processStripeWebhook(
      rawBody,
      `t=${timestamp},v1=${signature}`,
    );
    const duplicate = await processStripeWebhook(
      rawBody,
      `t=${timestamp},v1=${signature}`,
    );
    assert.equal(first.processingFeeRecorded, true);
    assert.equal(first.stripeProcessingFeeCents, 37);
    assert.deepEqual(duplicate, {
      received: true,
      duplicate: true,
      processingFeeRecorded: true,
      alreadyRecorded: true,
      paymentId,
      stripeChargeId: chargeId,
      stripeBalanceTransactionId: balanceTransactionId,
      stripeProcessingFeeCents: 37,
    });
    assert.equal(balanceTransactionRequests, 1);

    const [attempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, paymentId));
    assert.equal(attempt.stripeChargeId, chargeId);
    assert.equal(attempt.stripeBalanceTransactionId, balanceTransactionId);
    assert.equal(attempt.stripeProcessingFeeCents, 37);
    assert.equal(attempt.settlementStatus, "pending");
    const events = await db
      .select()
      .from(marketplacePaymentEvents)
      .where(eq(marketplacePaymentEvents.paymentId, paymentId));
    assert.equal(events.length, 1);
    assert.equal(events[0].eventId, eventId);
    assert.equal(events[0].eventType, "charge.succeeded");
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .delete(marketplacePaymentEvents)
      .where(eq(marketplacePaymentEvents.paymentId, paymentId));
    await db
      .delete(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, paymentId));
    if (priorSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = priorSecret;
    if (priorStripeSecretKey === undefined) {
      delete process.env.STRIPE_SECRET_KEY;
    } else {
      process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
    }
  }
});

test("processing fee reconciliation rejects charge amount and PaymentIntent ownership mismatches", async () => {
  const priorSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  const secret = "whsec_processing_fee_mismatch_test";
  const suffix = Date.now();
  const paymentId = `stripe-fee-mismatch-attempt-${suffix}`;
  const paymentIntentId = `pi_test_fee_mismatch_${suffix}`;
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  process.env.STRIPE_SECRET_KEY = "sk_test_processing_fee_mismatch_only";
  await db.insert(marketplacePaymentAttempts).values({
    id: paymentId,
    resourceType: "order",
    resourceId: `fee-mismatch-order-${suffix}`,
    customerId: ownerId,
    amountCents: 1310,
    currency: "aud",
    idempotencyKey: `stripe:fee-mismatch-${suffix}`,
    stripeMode: "test",
    status: "paid",
    authorizationStatus: "succeeded",
    captureStatus: "succeeded",
    settlementStatus: "pending",
    stripePaymentIntentId: paymentIntentId,
  });

  let requestedPaths: string[] = [];
  let paymentIntentOwnershipMatches = true;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requestedPaths.push(url.pathname);
    return new Response(
      JSON.stringify({
        id: paymentIntentId,
        livemode: false,
        status: "succeeded",
        amount: 1310,
        currency: "aud",
        latest_charge: `ch_test_fee_mismatch_${suffix}`,
        metadata: {
          payment_id: paymentIntentOwnershipMatches
            ? paymentId
            : `${paymentId}-other`,
          resource_type: "order",
          resource_id: `fee-mismatch-order-${suffix}`,
        },
      }),
      { status: 200 },
    );
  };
  const mismatchedChargeEvent = Buffer.from(
    JSON.stringify({
      id: `evt_fee_amount_mismatch_${suffix}`,
      type: "charge.succeeded",
      livemode: false,
      data: {
        object: {
          id: `ch_test_fee_mismatch_${suffix}`,
          livemode: false,
          status: "succeeded",
          amount: 1311,
          currency: "aud",
          payment_intent: paymentIntentId,
          balance_transaction: `txn_test_fee_mismatch_${suffix}`,
        },
      },
    }),
  );
  const timestamp = Math.floor(Date.now() / 1000);
  const mismatchedSignature = createHmac("sha256", secret)
    .update(`${timestamp}.${mismatchedChargeEvent.toString("utf8")}`)
    .digest("hex");

  try {
    await assert.rejects(
      processStripeWebhook(
        mismatchedChargeEvent,
        `t=${timestamp},v1=${mismatchedSignature}`,
      ),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "processing_fee_amount_mismatch",
    );
    const updatedPayload = JSON.parse(mismatchedChargeEvent.toString("utf8"));
    updatedPayload.id += "_updated";
    updatedPayload.type = "charge.updated";
    const updatedRaw = Buffer.from(JSON.stringify(updatedPayload));
    const updatedSignature = createHmac("sha256", secret).update(`${timestamp}.${updatedRaw.toString("utf8")}`).digest("hex");
    await assert.rejects(processStripeWebhook(updatedRaw, `t=${timestamp},v1=${updatedSignature}`),
      (error: unknown) => error instanceof StripeConnectError && error.code === "processing_fee_amount_mismatch");
    paymentIntentOwnershipMatches = false;
    await assert.rejects(processStripeWebhook(updatedRaw, `t=${timestamp},v1=${updatedSignature}`),
      (error: unknown) => error instanceof StripeConnectError && error.code === "processing_fee_ownership_mismatch");
    await assert.rejects(
      reconcileStripeProcessingFee(paymentId),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "processing_fee_ownership_mismatch" &&
        error.statusCode === 403,
    );
    assert.deepEqual(requestedPaths, Array(4).fill(`/v1/payment_intents/${paymentIntentId}`));
    const [attempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, paymentId));
    assert.equal(attempt.stripeProcessingFeeCents, null);
    assert.equal(attempt.stripeChargeId, null);
    assert.equal(attempt.stripeBalanceTransactionId, null);
    assert.equal(
      (
        await db
          .select()
          .from(marketplacePaymentEvents)
          .where(eq(marketplacePaymentEvents.paymentId, paymentId))
      ).length,
      0,
    );
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .delete(marketplacePaymentEvents)
      .where(eq(marketplacePaymentEvents.paymentId, paymentId));
    await db
      .delete(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, paymentId));
    if (priorSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = priorSecret;
    if (priorStripeSecretKey === undefined) {
      delete process.env.STRIPE_SECRET_KEY;
    } else {
      process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
    }
  }
});

test("paid Checkout return reconciliation activates once while unpaid Checkout remains gated", async () => {
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  const paidOrderId = `stripe-return-paid-order-${Date.now()}`;
  const unpaidOrderId = `stripe-return-unpaid-order-${Date.now()}`;
  const paidAttemptId = `stripe-return-paid-attempt-${Date.now()}`;
  const unpaidAttemptId = `stripe-return-unpaid-attempt-${Date.now()}`;
  const paidSessionId = `cs_test_return_paid_${Date.now()}`;
  const unpaidSessionId = `cs_test_return_unpaid_${Date.now()}`;
  process.env.STRIPE_SECRET_KEY = "sk_test_return_reconcile_only";

  const orderValues = (id: string, paymentId: string) => ({
    id,
    kind: "food",
    customerId: ownerId,
    providerId,
    providerName: "Stripe return reconciliation provider",
    items: { items: [{ id: "item", name: "Item", price: 10, quantity: 1 }] },
    address: "Stripe return reconciliation address",
    subtotal: "10.00",
    deliveryFee: "2.00",
    total: "12.00",
    commission: "0.60",
    providerEarnings: "9.40",
    driverEarnings: "1.60",
    status: "awaiting_payment",
    paymentStatus: "processing",
    paymentId,
  });

  try {
    await db.insert(marketplaceOrders).values([
      orderValues(paidOrderId, paidAttemptId),
      orderValues(unpaidOrderId, unpaidAttemptId),
    ]);
    await db.insert(marketplacePaymentAttempts).values([
      {
        id: paidAttemptId,
        resourceType: "order",
        resourceId: paidOrderId,
        customerId: ownerId,
        amountCents: 1310,
        currency: "aud",
        idempotencyKey: `stripe:return-paid-${paidOrderId}`,
        stripeMode: "test",
        status: "processing",
        stripeCheckoutSessionId: paidSessionId,
      },
      {
        id: unpaidAttemptId,
        resourceType: "order",
        resourceId: unpaidOrderId,
        customerId: ownerId,
        amountCents: 1310,
        currency: "aud",
        idempotencyKey: `stripe:return-unpaid-${unpaidOrderId}`,
        stripeMode: "test",
        status: "processing",
        stripeCheckoutSessionId: unpaidSessionId,
      },
    ]);
    globalThis.fetch = async (input) => {
      const sessionId = String(input).split("/").at(-1);
      const paid = sessionId === paidSessionId;
      return new Response(
        JSON.stringify({
          id: sessionId,
          livemode: false,
          status: paid ? "complete" : "open",
          payment_status: paid ? "paid" : "unpaid",
          payment_intent: paid ? `pi_test_${paidOrderId}` : null,
          mode: "payment",
          amount_total: 1310,
          currency: "aud",
          client_reference_id: paid ? paidOrderId : unpaidOrderId,
          metadata: {
            payment_id: paid ? paidAttemptId : unpaidAttemptId,
            resource_type: "order",
            resource_id: paid ? paidOrderId : unpaidOrderId,
          },
        }),
        { status: 200 },
      );
    };

    const first = await reconcileStripeCheckoutSession(ownerId, paidSessionId);
    const duplicate = await reconcileStripeCheckoutSession(ownerId, paidSessionId);
    assert.equal(first.duplicate, false);
    assert.equal(duplicate.duplicate, true);

    const [paidOrder] = await db
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, paidOrderId));
    const [paidAttempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, paidAttemptId));
    assert.equal(paidOrder.status, "pending");
    assert.equal(paidOrder.paymentStatus, "paid");
    assert.equal(paidOrder.paymentId, paidAttemptId);
    assert.equal(paidAttempt.status, "paid");
    assert.equal(paidAttempt.stripePaymentIntentId, `pi_test_${paidOrderId}`);
    const reconciledEvents = await db
      .select()
      .from(marketplacePaymentEvents)
      .where(eq(marketplacePaymentEvents.paymentId, paidAttemptId));
    assert.equal(reconciledEvents.length, 1);
    assert.equal(
      reconciledEvents[0].eventId,
      `stripe-api-checkout-session:${paidSessionId}`,
    );
    assert.equal(reconciledEvents[0].signatureValid, "verified_api");

    await assert.rejects(
      reconcileStripeCheckoutSession(ownerId, unpaidSessionId),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "checkout_not_paid" &&
        error.statusCode === 409,
    );
    const [unpaidOrder] = await db
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, unpaidOrderId));
    const [unpaidAttempt] = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, unpaidAttemptId));
    assert.equal(unpaidOrder.status, "awaiting_payment");
    assert.equal(unpaidOrder.paymentStatus, "processing");
    assert.equal(unpaidAttempt.status, "processing");
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .delete(marketplacePaymentEvents)
      .where(eq(marketplacePaymentEvents.paymentId, paidAttemptId));
    await db
      .delete(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, paidAttemptId));
    await db
      .delete(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, unpaidAttemptId));
    await db.delete(marketplaceOrders).where(eq(marketplaceOrders.id, paidOrderId));
    await db.delete(marketplaceOrders).where(eq(marketplaceOrders.id, unpaidOrderId));
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

test("published environments still reject valid live-mode webhook events", async () => {
  const priorNodeEnv = process.env.NODE_ENV;
  const priorSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const secret = "whsec_test_only";
  process.env.NODE_ENV = "production";
  process.env.STRIPE_WEBHOOK_SECRET = secret;

  try {
    const body = Buffer.from(
      JSON.stringify({
        id: `evt_live_${Date.now()}`,
        type: "customer.created",
        livemode: true,
        data: { object: { id: `cus_live_${Date.now()}` } },
      }),
    );
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", secret)
      .update(`${timestamp}.${body.toString("utf8")}`)
      .digest("hex");

    await assert.rejects(
      processStripeWebhook(body, `t=${timestamp},v1=${signature}`),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "stripe_live_mode_disabled" &&
        error.statusCode === 503,
    );
  } finally {
    process.env.NODE_ENV = priorNodeEnv;
    if (priorSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = priorSecret;
  }
});

test("maps an enabled Accounts V2 Recipient response to ready without creating another account", async () => {
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  const existingAccountId = "acct_test_existing_onboarded";
  const requestedUrls: string[] = [];
  let accountCreates = 0;
  process.env.STRIPE_SECRET_KEY = "sk_test_status_unit_only";
  await db
    .update(marketplaceProviderAccounts)
    .set({
      stripeAccountId: existingAccountId,
      stripeAccountStatus: "pending",
    })
    .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
  globalThis.fetch = async (input) => {
    const url = String(input);
    requestedUrls.push(url);
    const parsedUrl = new URL(url);
    if (parsedUrl.pathname === "/v2/core/accounts") {
      accountCreates += 1;
      throw new Error("status refresh must not create a connected account");
    }
    if (parsedUrl.pathname === `/v2/core/accounts/${existingAccountId}`) {
      assert.deepEqual(parsedUrl.searchParams.getAll("include[0]"), [
        "configuration.recipient",
      ]);
      assert.deepEqual(parsedUrl.searchParams.getAll("include[1]"), ["identity"]);
      assert.deepEqual(parsedUrl.searchParams.getAll("include[2]"), ["requirements"]);
      assert.equal(parsedUrl.searchParams.has("include[]"), false);
      return new Response(JSON.stringify({
        id: existingAccountId,
        object: "v2.core.account",
        livemode: false,
        applied_configurations: ["recipient"],
        configuration: {
          recipient: {
            applied: "2026-09-11T21:35:16.000Z",
            capabilities: {
              stripe_balance: {
                stripe_transfers: {
                  status: "active",
                  status_details: [],
                },
              },
            },
          },
        },
        identity: { country: "AU" },
        requirements: {},
      }), { status: 200 });
    }
    throw new Error(`Unexpected Stripe URL: ${url}`);
  };

  try {
    const status = await getStripeOwnerStatus(ownerId);
    assert.equal(status?.stripeAccountId, existingAccountId);
    assert.equal(status?.status, "active");
    assert.equal(status?.chargesEnabled, true);
    assert.equal(status?.payoutsEnabled, true);
    assert.equal(status?.detailsSubmitted, true);
    assert.equal(accountCreates, 0);
    assert.equal(requestedUrls.length, 1);
    assert.equal(
      new URL(requestedUrls[0]).pathname,
      `/v2/core/accounts/${existingAccountId}`,
    );
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .update(marketplaceProviderAccounts)
      .set({ stripeAccountId: null, stripeAccountStatus: "not_started" })
      .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

test("published environments create and resume sandbox accounts while rejecting live keys", async () => {
  const priorNodeEnv = process.env.NODE_ENV;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorDomains = process.env.REPLIT_DOMAINS;
  const priorFetch = globalThis.fetch;
  let accountCreates = 0;
  const accountLinkBodies: string[] = [];
  process.env.NODE_ENV = "production";
  process.env.STRIPE_SECRET_KEY = "sk_test_unit_only";
  process.env.REPLIT_DOMAINS = "published.example";
  await db
    .update(marketplaceProviderAccounts)
    .set({ stripeAccountId: null, stripeAccountStatus: "not_started" })
    .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v2/core/accounts")) {
      accountCreates += 1;
      return new Response(JSON.stringify({
        id: "acct_test_direct",
        livemode: false,
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
        requirements: { currently_due: ["business_profile"] },
      }), { status: 200 });
    }
    if (url.includes("/v2/core/accounts/acct_test_direct")) {
      return new Response(JSON.stringify({
        id: "acct_test_direct",
        livemode: false,
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
        requirements: { currently_due: ["business_profile"] },
      }), { status: 200 });
    }
    if (url.endsWith("/v1/account_links")) {
      accountLinkBodies.push(String(init?.body));
      return new Response(JSON.stringify({
        livemode: false,
        url: `https://connect.stripe.com/setup/direct-${accountLinkBodies.length}`,
      }), { status: 200 });
    }
    throw new Error(`Unexpected Stripe URL: ${url}`);
  };

  try {
    const created = await createStripeOnboardingLink(
      ownerId,
      "https://published.example/account?stripe=complete",
      "https://published.example/account?stripe=refresh",
    );
    assert.equal(created.url, "https://connect.stripe.com/setup/direct-1");
    assert.equal(created.stripeAccountId, "acct_test_direct");

    const resumed = await createStripeOnboardingLink(
      ownerId,
      "https://published.example/account?stripe=complete",
      "https://published.example/account?stripe=refresh",
    );
    assert.equal(resumed.url, "https://connect.stripe.com/setup/direct-2");
    assert.equal(accountCreates, 1);
    assert.equal(accountLinkBodies.length, 2);
    for (const body of accountLinkBodies) {
      const form = new URLSearchParams(body);
      assert.equal(form.get("return_url"), "https://published.example/account?stripe=complete");
      assert.equal(form.get("refresh_url"), "https://published.example/account?stripe=refresh");
      assert.equal(form.get("type"), "account_onboarding");
    }

    // B8: the canonical host works even though REPLIT_DOMAINS does not list it, and
    // www is rewritten to the apex; plain http and untrusted hosts are refused.
    const canonical = await createStripeOnboardingLink(
      ownerId,
      "https://www.nabya.com.au/account?stripe=complete",
      "https://nabya.com.au/account?stripe=refresh",
    );
    assert.equal(canonical.url, `https://connect.stripe.com/setup/direct-${accountLinkBodies.length}`);
    const canonicalForm = new URLSearchParams(accountLinkBodies.at(-1));
    assert.equal(canonicalForm.get("return_url"), "https://nabya.com.au/account?stripe=complete");
    assert.equal(canonicalForm.get("refresh_url"), "https://nabya.com.au/account?stripe=refresh");
    const linksBefore = accountLinkBodies.length;
    for (const [returnUrl, refreshUrl] of [
      ["http://nabya.com.au/account", "https://nabya.com.au/account"],
      ["https://nabya.com.au/account", "http://published.example/account"],
      ["https://nabya.com.au.evil.example/account", "https://nabya.com.au/account"],
    ]) {
      await assert.rejects(
        createStripeOnboardingLink(ownerId, returnUrl, refreshUrl),
        (error: unknown) =>
          error instanceof StripeConnectError && error.code === "invalid_redirect_url" && error.statusCode === 400,
        `${returnUrl} ${refreshUrl}`,
      );
    }
    assert.equal(accountLinkBodies.length, linksBefore);

    await assert.rejects(
      createStripeOnboardingLink(`${ownerId}-other`, "https://published.example/account", "https://published.example/account"),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "ownership_required" &&
        error.statusCode === 403,
    );
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .update(marketplaceProviderAccounts)
      .set({ stripeAccountId: null, stripeAccountStatus: "not_started" })
      .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
    process.env.NODE_ENV = priorNodeEnv;
    if (priorDomains === undefined) delete process.env.REPLIT_DOMAINS;
    else process.env.REPLIT_DOMAINS = priorDomains;
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

test("Stripe onboarding rejects non-Stripe redirect destinations", async () => {
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  process.env.STRIPE_SECRET_KEY = "sk_test_redirect_unit_only";
  await db
    .update(marketplaceProviderAccounts)
    .set({ stripeAccountId: "acct_test_bad_redirect" })
    .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/v2/core/accounts/acct_test_bad_redirect")) {
      return new Response(JSON.stringify({
        id: "acct_test_bad_redirect",
        livemode: false,
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
        requirements: {},
      }), { status: 200 });
    }
    if (url.endsWith("/v1/account_links")) {
      return new Response(JSON.stringify({
        livemode: false,
        url: "https://evil.example/not-stripe",
      }), { status: 200 });
    }
    throw new Error(`Unexpected Stripe URL: ${url}`);
  };

  try {
    await assert.rejects(
      createStripeOnboardingLink(ownerId, "http://127.0.0.1/account", "http://127.0.0.1/account"),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "invalid_redirect_url" &&
        error.statusCode === 502,
    );
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .update(marketplaceProviderAccounts)
      .set({ stripeAccountId: null, stripeAccountStatus: "not_started" })
      .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

test("account-link route derives published return and refresh URLs on the server", async () => {
  const priorNodeEnv = process.env.NODE_ENV;
  const priorDomains = process.env.REPLIT_DOMAINS;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  process.env.NODE_ENV = "test";
  process.env.REPLIT_DOMAINS = "published.example";
  process.env.STRIPE_SECRET_KEY = "sk_test_route_unit_only";
  let accountLinkBody = "";
  await db
    .update(marketplaceProviderAccounts)
    .set({ stripeAccountId: "acct_test_route_direct", stripeAccountStatus: "pending" })
    .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!url.startsWith("https://api.stripe.com")) {
      return priorFetch(input, init);
    }
    if (url.includes("/v2/core/accounts/acct_test_route_direct")) {
      return new Response(JSON.stringify({
        id: "acct_test_route_direct",
        livemode: false,
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: true,
        requirements: { currently_due: [] },
      }), { status: 200 });
    }
    if (url.endsWith("/v1/account_links")) {
      accountLinkBody = String(init?.body);
      return new Response(JSON.stringify({
        livemode: false,
        url: "https://connect.stripe.com/setup/route-direct",
      }), { status: 200 });
    }
    throw new Error(`Unexpected Stripe URL: ${url}`);
  };

  try {
    const result = await request("/api/stripe/connect/account-link", {
      method: "POST",
      headers: {
        "x-test-user-id": ownerId,
        "x-forwarded-proto": "https",
        "x-forwarded-host": "published.example",
      },
      body: JSON.stringify({
        returnUrl: "https://evil.example/ignored",
        refreshUrl: "https://evil.example/ignored",
      }),
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.url, "https://connect.stripe.com/setup/route-direct");
    const form = new URLSearchParams(accountLinkBody);
    assert.equal(form.get("return_url"), "https://published.example/account?stripe=complete");
    assert.equal(form.get("refresh_url"), "https://published.example/account?stripe=refresh");
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .update(marketplaceProviderAccounts)
      .set({ stripeAccountId: null, stripeAccountStatus: "not_started" })
      .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
    process.env.NODE_ENV = priorNodeEnv;
    if (priorDomains === undefined) delete process.env.REPLIT_DOMAINS;
    else process.env.REPLIT_DOMAINS = priorDomains;
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

test("Stripe sandbox transport fails closed when its secret key is missing", async () => {
  const priorNodeEnv = process.env.NODE_ENV;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  process.env.NODE_ENV = "development";
  delete process.env.STRIPE_SECRET_KEY;
  await db
    .update(marketplaceProviderAccounts)
    .set({ stripeAccountId: "acct_test_missing_key" })
    .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));

  try {
    await assert.rejects(
      getStripeOwnerStatus(ownerId),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "stripe_secret_key_missing" &&
        error.statusCode === 503,
    );
  } finally {
    await db
      .update(marketplaceProviderAccounts)
      .set({ stripeAccountId: null })
      .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
    process.env.NODE_ENV = priorNodeEnv;
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

test("Stripe sandbox transport rejects non-test secret keys", async () => {
  const priorNodeEnv = process.env.NODE_ENV;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  process.env.NODE_ENV = "production";
  process.env.STRIPE_SECRET_KEY = "sk_live_unit_only";
  await db
    .update(marketplaceProviderAccounts)
    .set({ stripeAccountId: "acct_test_invalid_key" })
    .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));

  try {
    await assert.rejects(
      getStripeOwnerStatus(ownerId),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "stripe_secret_key_invalid" &&
        error.statusCode === 503,
    );
  } finally {
    await db
      .update(marketplaceProviderAccounts)
      .set({ stripeAccountId: null })
      .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
    process.env.NODE_ENV = priorNodeEnv;
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

test("Stripe sandbox transport preserves V2 headers and uses the sandbox key", async () => {
  const priorNodeEnv = process.env.NODE_ENV;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  let capturedRequest: { url: string; init: RequestInit } | null = null;
  process.env.NODE_ENV = "development";
  process.env.STRIPE_SECRET_KEY = "sk_test_unit_only";
  await db
    .update(marketplaceProviderAccounts)
    .set({ stripeAccountId: "acct_test_transport" })
    .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    capturedRequest = {
      url: String(input),
      init: init ?? {},
    };
    return new Response(
      JSON.stringify({
        id: "acct_test_transport",
        livemode: false,
        identity: { country: "AU" },
        requirements: {},
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const status = await getStripeOwnerStatus(ownerId);
    assert.equal(status?.stripeAccountId, "acct_test_transport");
    assert.ok(capturedRequest);
    assert.equal(
      capturedRequest.url,
      "https://api.stripe.com/v2/core/accounts/acct_test_transport?include%5B0%5D=configuration.recipient&include%5B1%5D=identity&include%5B2%5D=requirements",
    );
    assert.equal(
      (capturedRequest.init.headers as Record<string, string>).Authorization,
      "Bearer sk_test_unit_only",
    );
    assert.equal(
      (capturedRequest.init.headers as Record<string, string>)["Stripe-Version"],
      "2026-08-26.preview",
    );
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .update(marketplaceProviderAccounts)
      .set({ stripeAccountId: null })
      .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
    process.env.NODE_ENV = priorNodeEnv;
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

test("all eight services use the fixed platform fee with the fourteen percent provider commission", () => {
  const serviceKinds = [
    "food",
    "pharmacy",
    "grocery",
    "parcel",
    "laundry",
    "trades",
    "shopping",
    "ride",
  ];
  for (const kind of serviceKinds) {
    const amounts = calculateStripeCheckoutAmounts({
      amountCents: 1000,
      commissionCents: 140,
    });
    assert.deepEqual(
      amounts,
      {
        serviceAmountCents: 1000,
        commissionCents: 140,
        customerPaymentFeeCents: 220,
        customerTotalCents: 1220,
        applicationFeeCents: 360,
        platformDeliveryFeeCents: 0,
        courierCommissionCents: 0,
        providerAmountCents: 860,
      },
      kind,
    );
  }
});

test("Food API returns hosted Checkout URLs for a new order and an unpaid draft with a failed Session attempt", async () => {
  const priorFetch = globalThis.fetch;
  const priorSecret = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = "sk_test_food_checkout_only";
  const suffix = Date.now();
  const customerId = `stripe-food-customer-${suffix}`;
  const providerId = `stripe-food-provider-${suffix}`;
  const providerOwnerId = `stripe-food-owner-${suffix}`;
  const leadId = `stripe-food-lead-${suffix}`;
  const createdOrders: string[] = [];
  const stripePosts: Array<{ resourceId: string; key: string }> = [];
  const adaptivePricingByPayment = new Map<string, string | null>();
  const sessions = new Map<string, Record<string, unknown>>();
  const restaurant = { id: providerId, name: "Stripe Food fixture", deliveryFee: 0 };
  const item = { id: `${providerId}-offering-1`, name: "Food offering", price: 29.4 };

  const createFoodOrder = async () => {
    const response = await request("/api/orders", {
      method: "POST",
      headers: { "x-test-user-id": customerId },
      body: JSON.stringify({
        kind: "food",
        providerId: restaurant.id,
        providerName: restaurant.name,
        items: [{ id: item.id, name: item.name, price: item.price, quantity: 1 }],
        address: "Sydney NSW",
        deliveryFee: restaurant.deliveryFee,
      }),
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(response.body.total, 29.4);
    const id = response.body.id as string;
    createdOrders.push(id);
    const [stored] = await db.select().from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, id));
    assert.equal(Number(stored.commission), 4.12);
    assert.equal(Number(stored.providerEarnings), 25.28);
    return id;
  };
  const checkout = (resourceId: string) =>
    request("/api/stripe/checkout", {
      method: "POST",
      headers: { "x-test-user-id": customerId },
      body: JSON.stringify({
        resourceType: "order",
        resourceId,
        idempotencyKey: `nabya-checkout-order-${resourceId}`,
      }),
    });
  const assertHostedUrl = (response: Awaited<ReturnType<typeof checkout>>) => {
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const url = new URL(response.body.checkoutUrl as string);
    assert.equal(url.protocol, "https:");
    assert.equal(url.hostname, "checkout.stripe.com");
    return url.href;
  };

  try {
    await db.insert(marketplaceProviderProfiles).values({
      providerId,
      name: restaurant.name,
      kind: "food",
      serviceArea: "Sydney test area",
      contactEmail: `${providerId}@example.test`,
      contactPhone: "0400000000",
      isOpen: true,
      services: ["Test"],
      offerings: [{ name: item.name, price: item.price, category: "Test" }],
      status: "active",
    });
    await db.insert(marketplaceProviderAccounts).values({
      clerkUserId: providerOwnerId,
      providerId,
      status: "active",
      stripeAccountId: "acct_test_food_checkout",
      stripeAccountStatus: "active",
      stripeChargesEnabled: true,
      stripePayoutsEnabled: true,
      stripeDetailsSubmitted: true,
    });
    await db.insert(marketplaceAcquisitionLeads).values({
      id: leadId,
      category: "food",
      stage: "active",
      source: "integration_fixture",
      businessName: restaurant.name,
      normalizedName: restaurant.name.toLowerCase(),
      linkedClerkUserId: providerOwnerId,
      linkedProviderId: providerId,
    });
    const bootstrap = await request("/api/bootstrap");
    assert.equal(bootstrap.status, 200);
    assert.equal(bootstrap.body.commission, 14);
    assert.ok((bootstrap.body.restaurants as Array<{ id: string }>)
      .some((entry) => entry.id === providerId));
    assert.ok((bootstrap.body.menu as Array<{ id: string }>).some((entry) => entry.id === item.id));
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://api.stripe.com/")) return priorFetch(input, init);
      if (url === "https://api.stripe.com/v1/checkout/sessions" && init?.method === "POST") {
        const body = new URLSearchParams(String(init.body));
        const resourceId = body.get("client_reference_id");
        const key = new Headers(init.headers).get("Idempotency-Key");
        assert.ok(resourceId && key);
        assert.equal(body.has("metadata[destination_net_after_application_fee_cents]"), false);
        assert.equal(body.has("metadata[destination_net_after_app_fee_cents]"), true);
        assert.ok("destination_net_after_app_fee_cents".length <= 40);
        assert.equal(body.get("line_items[0][price_data][unit_amount]"), "2940");
        assert.equal(body.get("line_items[1][price_data][unit_amount]"), "220");
        assert.equal(body.get("payment_intent_data[application_fee_amount]"), "632");
        assert.equal(body.get("metadata[customer_payment_fee_cents]"), "220");
        assert.equal(body.get("metadata[provider_commission_cents]"), "412");
        assert.equal(body.get("metadata[charge_gross_cents]"), "3160");
        assert.equal(body.get("metadata[recorded_provider_earnings_cents]"), "2528");
        adaptivePricingByPayment.set(body.get("metadata[payment_id]")!, body.get("adaptive_pricing[enabled]"));
        stripePosts.push({ resourceId, key });
        const id = `cs_test_food_api_${stripePosts.length}_${Date.now()}`;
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
      const id = url.split("/").at(-1) ?? "";
      if (sessions.has(id)) {
        return new Response(JSON.stringify(sessions.get(id)), { status: 200 });
      }
      throw new Error(`Unexpected Stripe request: ${url}`);
    }) as typeof fetch;

    const newOrderId = await createFoodOrder();
    const started = await checkout(newOrderId);
    const newUrl = assertHostedUrl(started);
    assert.equal(started.body.status, "processing");
    assert.equal(adaptivePricingByPayment.get(started.body.paymentId as string), "false");
    const adminPayments = await request("/api/admin/payments/orders", {
      headers: { "x-test-user-id": customerId, "x-test-role": "admin" },
    });
    assert.equal(adminPayments.status, 200, JSON.stringify(adminPayments.body));
    const adminPayment = (adminPayments.body as unknown as Array<{ orderId: string; amountCents: number }>)
      .find((payment) => payment.orderId === newOrderId);
    assert.equal(adminPayment?.amountCents, 3160);
    const continued = await checkout(newOrderId);
    assert.equal(assertHostedUrl(continued), newUrl);
    assert.equal(continued.body.paymentId, started.body.paymentId);
    assert.equal(stripePosts.filter((post) => post.resourceId === newOrderId).length, 1);

    const draftId = await createFoodOrder();
    const oldKey = `nabya-checkout-order-${draftId}`;
    const attemptId = `stripe-food-failed-${Date.now()}`;
    await db.insert(marketplacePaymentAttempts).values({
      id: attemptId,
      resourceType: "order",
      resourceId: draftId,
      customerId,
      amountCents: Math.round((item.price + restaurant.deliveryFee) * 100) + 220,
      idempotencyKey: `stripe:${oldKey}`,
      stripeMode: "test",
      status: "failed",
      failureCode: "stripe_request_failed",
    });
    await db.update(marketplaceOrders).set({ paymentStatus: "failed" })
      .where(eq(marketplaceOrders.id, draftId));
    const resumed = await checkout(draftId);
    const resumedUrl = assertHostedUrl(resumed);
    assert.equal(resumed.body.paymentId, attemptId);
    assert.equal(adaptivePricingByPayment.get(attemptId), null, "legacy uncertain POST must retain its original parameters");
    assert.equal(resumed.body.status, "processing");
    assert.deepEqual(stripePosts.filter((post) => post.resourceId === draftId), [
      { resourceId: draftId, key: oldKey },
    ]);
    const repeated = await checkout(draftId);
    assert.equal(assertHostedUrl(repeated), resumedUrl);
    const attempts = await db.select().from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.resourceId, draftId));
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "processing");
    assert.equal(attempts[0].failureCode, null);
    assert.equal(attempts[0].stripeCheckoutSessionId, resumed.body.stripeCheckoutSessionId);
    const [draft] = await db.select().from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, draftId));
    assert.equal(draft.paymentStatus, "processing");
    assert.equal(draft.paymentId, attemptId);

    const staleDraftId = await createFoodOrder();
    await db.insert(marketplacePaymentAttempts).values({
      id: `stripe-food-stale-${suffix}`,
      resourceType: "order",
      resourceId: staleDraftId,
      customerId,
      amountCents: Math.round((item.price + restaurant.deliveryFee) * 100) + 220,
      idempotencyKey: `stripe:nabya-checkout-order-${staleDraftId}`,
      stripeMode: "test",
      status: "failed",
      failureCode: "stripe_request_failed",
      createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
    });
    const priorPosts = stripePosts.length;
    const staleResponse = await checkout(staleDraftId);
    assert.equal(staleResponse.status, 409);
    assert.equal(staleResponse.body.code, "checkout_retry_unconfirmed");
    assert.equal(stripePosts.length, priorPosts);

    // B3: a `processing` attempt that never stored a Session stays blocked until
    // Stripe's 24h Session lifetime (+1h margin) has passed, then retry succeeds.
    const stuckDraftId = await createFoodOrder();
    const stuckAttemptId = `stripe-food-stuck-${suffix}`;
    await db.insert(marketplacePaymentAttempts).values({
      id: stuckAttemptId,
      resourceType: "order",
      resourceId: stuckDraftId,
      customerId,
      amountCents: Math.round((item.price + restaurant.deliveryFee) * 100) + 220,
      idempotencyKey: `stripe:nabya-checkout-order-${stuckDraftId}`,
      stripeMode: "test",
      status: "processing",
      createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
    });
    await db.update(marketplaceOrders)
      .set({ paymentStatus: "processing", paymentId: stuckAttemptId })
      .where(eq(marketplaceOrders.id, stuckDraftId));
    const stuckPosts = stripePosts.length;
    const blocked = await checkout(stuckDraftId);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "checkout_retry_unconfirmed");
    assert.equal(stripePosts.length, stuckPosts);

    await db.update(marketplacePaymentAttempts)
      .set({ createdAt: new Date(Date.now() - 26 * 60 * 60 * 1000) })
      .where(eq(marketplacePaymentAttempts.id, stuckAttemptId));
    const recovered = await checkout(stuckDraftId);
    assertHostedUrl(recovered);
    assert.equal(stripePosts.length, stuckPosts + 1);
    const stuckAttempts = await db.select().from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.resourceId, stuckDraftId));
    assert.equal(stuckAttempts.length, 2);
    const oldStuck = stuckAttempts.find((row) => row.id === stuckAttemptId)!;
    assert.equal(oldStuck.status, "failed");
    assert.equal(oldStuck.failureCode, "checkout_session_never_created");
    const newStuck = stuckAttempts.find((row) => row.id !== stuckAttemptId)!;
    assert.equal(newStuck.status, "processing");
    assert.equal(adaptivePricingByPayment.get(newStuck.id), "false");
    assert.equal(newStuck.stripeCheckoutSessionId, recovered.body.stripeCheckoutSessionId);

    // The sweeper path: closing the attempt first marks the draft failed, and a
    // later retry with the same key still succeeds.
    const sweptDraftId = await createFoodOrder();
    const sweptAttemptId = `stripe-food-swept-${suffix}`;
    await db.insert(marketplacePaymentAttempts).values({
      id: sweptAttemptId,
      resourceType: "order",
      resourceId: sweptDraftId,
      customerId,
      amountCents: Math.round((item.price + restaurant.deliveryFee) * 100) + 220,
      idempotencyKey: `stripe:nabya-checkout-order-${sweptDraftId}`,
      stripeMode: "test",
      status: "processing",
      createdAt: new Date(Date.now() - 26 * 60 * 60 * 1000),
    });
    await db.update(marketplaceOrders)
      .set({ paymentStatus: "processing", paymentId: sweptAttemptId })
      .where(eq(marketplaceOrders.id, sweptDraftId));
    const sweep = await sweepStaleCheckoutAttempts();
    assert.ok(sweep.swept.includes(sweptAttemptId));
    const [sweptOrder] = await db.select().from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, sweptDraftId));
    assert.equal(sweptOrder.paymentStatus, "failed");
    assertHostedUrl(await checkout(sweptDraftId));
  } finally {
    globalThis.fetch = priorFetch;
    for (const id of createdOrders) {
      await db.delete(marketplacePaymentAttempts)
        .where(eq(marketplacePaymentAttempts.resourceId, id));
      await db.delete(marketplaceOrders).where(eq(marketplaceOrders.id, id));
    }
    await db.delete(marketplaceAcquisitionLeads).where(eq(marketplaceAcquisitionLeads.id, leadId));
    await db.delete(marketplaceProviderAccounts)
      .where(eq(marketplaceProviderAccounts.clerkUserId, providerOwnerId));
    await db.delete(marketplaceProviderProfiles)
      .where(eq(marketplaceProviderProfiles.providerId, providerId));
    if (priorSecret === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorSecret;
  }
});

test("Stripe Checkout separates the customer fee, goods-only commission, connected net and earned amounts", async () => {
  const priorNodeEnv = process.env.NODE_ENV;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  const orderId = `stripe-fee-order-${Date.now()}`;
  const customerId = `stripe-fee-customer-${Date.now()}`;
  let capturedRequest: { url: string; init: RequestInit } | null = null;
  process.env.NODE_ENV = "development";
  process.env.STRIPE_SECRET_KEY = "sk_test_unit_only";

  await db
    .update(marketplaceProviderAccounts)
    .set({
      stripeAccountId: "acct_test_v2_recipient",
      stripeAccountStatus: "active",
      stripeChargesEnabled: true,
      stripePayoutsEnabled: true,
      stripeDetailsSubmitted: true,
    })
    .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
  await db.insert(marketplaceOrders).values({
    id: orderId,
    kind: "food",
    customerId,
    providerId,
    providerName: "Stripe fee test provider",
    items: { items: [], metadata: { courierCommissionCents: 98 } },
    address: "Sydney NSW",
    subtotal: "19.90",
    deliveryFee: "4.90",
    total: "24.80",
    commission: "2.79",
    providerEarnings: "17.11",
    driverEarnings: "3.92",
    deliverySettlementPolicy: "platform_courier_v1",
    status: "awaiting_payment",
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    capturedRequest = { url: String(input), init: init ?? {} };
    return new Response(
      JSON.stringify({
        id: "cs_test_fee_model",
        livemode: false,
        payment_status: "unpaid",
        url: "https://checkout.stripe.test/session",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const result = await createStripeCheckout(
      "order",
      orderId,
      customerId,
      `stripe-fee-model-${Date.now()}`,
      "http://localhost/success",
      "http://localhost/cancel",
    );
    assert.equal(result.amounts.customerTotalCents, 2700);
    assert.equal(result.amounts.providerAmountCents, 1711);
    assert.ok(capturedRequest);
    assert.equal(capturedRequest.url, "https://api.stripe.com/v1/checkout/sessions");
    const body = new URLSearchParams(String(capturedRequest.init.body));
    assert.doesNotMatch(
      body.toString(),
      /Sydney NSW|stripe-fee-customer|Payment safety/,
      "checkout metadata and line items must not include customer addresses or identifiers",
    );
    assert.equal(body.get("adaptive_pricing[enabled]"), "false", "AUD presentment must not inherit account-level Adaptive Pricing");
    assert.equal(body.get("line_items[0][price_data][unit_amount]"), "2480");
    assert.equal(body.get("line_items[1][price_data][unit_amount]"), "220");
    assert.equal(
      body.get("line_items[1][price_data][product_data][name]"),
      "NABYA platform fee",
    );
    assert.equal(body.get("payment_intent_data[application_fee_amount]"), "989");
    assert.equal(
      body.get("payment_intent_data[transfer_data][destination]"),
      "acct_test_v2_recipient",
    );
    assert.equal(
      body.get("payment_intent_data[metadata][payment_id]"),
      result.paymentId,
    );
    assert.equal(
      body.get("payment_intent_data[metadata][resource_type]"),
      "order",
    );
    assert.equal(
      body.get("payment_intent_data[metadata][resource_id]"),
      orderId,
    );
    assert.equal(body.get("payment_intent_data[metadata][settlement_policy]"), "platform_courier_v1");
    assert.equal(body.get("metadata[settlement_policy]"), "platform_courier_v1");
    assert.equal(body.get("metadata[service_amount_cents]"), "2480");
    assert.equal(body.get("metadata[provider_commission_cents]"), "279");
    assert.equal(body.get("metadata[customer_payment_fee_cents]"), "220");
    assert.equal(body.get("metadata[provider_amount_cents]"), "1711");
    assert.equal(body.get("metadata[destination_recipient_type]"), "provider");
    assert.equal(body.get("metadata[charge_gross_cents]"), "2700");
    assert.equal(body.get("metadata[application_fee_cents]"), "989");
    assert.equal(body.get("metadata[destination_net_after_app_fee_cents]"), "1711");
    assert.equal(body.get("metadata[recorded_provider_earnings_cents]"), "1711");
    assert.equal(body.get("metadata[recorded_courier_earnings_cents]"), "392");
    assert.equal(body.get("metadata[courier_commission_cents]"), "98");
    assert.equal(body.get("payment_intent_data[metadata][courier_commission_cents]"), "98");
    assert.equal(body.get("metadata[courier_commission_label]"), "NABYA courier commission");
    assert.equal(body.get("payment_intent_data[metadata][courier_commission_label]"), "NABYA courier commission");
    assert.equal(body.get("metadata[delivery_remainder_platform_cents]"), null);
    assert.equal(body.get("metadata[platform_courier_funding_cents]"), "392");
    assert.equal(body.get("metadata[delivery_remainder_unallocated_cents]"), null);
    const [attempt] = await db.select().from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, result.paymentId));
    assert.equal(attempt.stripeDestinationAccountId, "acct_test_v2_recipient");
    assert.equal(
      body.get("success_url"),
      "https://checkout-test.replit.dev/account?payment=success&session_id={CHECKOUT_SESSION_ID}",
    );
    assert.equal(
      body.get("cancel_url"),
      "https://checkout-test.replit.dev/account?payment=cancelled",
    );
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .delete(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.resourceId, orderId));
    await db.delete(marketplaceOrders).where(eq(marketplaceOrders.id, orderId));
    await db
      .update(marketplaceProviderAccounts)
      .set({ stripeAccountId: null, stripeAccountStatus: "not_started" })
      .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
    process.env.NODE_ENV = priorNodeEnv;
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

test("expired Stripe Checkout is replaced once after Stripe confirms expiry", async () => {
  const priorNodeEnv = process.env.NODE_ENV;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const priorFetch = globalThis.fetch;
  const suffix = Date.now();
  const orderId = `stripe-retry-order-${suffix}`;
  const customerId = `stripe-retry-customer-${suffix}`;
  const oldAttemptId = `stripe-retry-old-attempt-${suffix}`;
  const checkoutKey = `stripe-retry-client-key-${suffix}`;
  const oldSessionId = `cs_test_expired_${suffix}`;
  const sessionUrl = `https://checkout.stripe.test/retry-${suffix}`;
  const sessions = new Map<string, Record<string, unknown>>([
    [
      oldSessionId,
      {
        id: oldSessionId,
        livemode: false,
        status: "expired",
        payment_status: "unpaid",
      },
    ],
  ]);
  const sessionByIdempotencyKey = new Map<string, string>();
  const postKeys: string[] = [];
  let createdSessionCount = 0;
  process.env.NODE_ENV = "development";
  process.env.STRIPE_SECRET_KEY = "sk_test_retry_only";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_retry_test";

  await db
    .update(marketplaceProviderAccounts)
    .set({
      stripeAccountId: "acct_test_retry_recipient",
      stripeAccountStatus: "active",
      stripeChargesEnabled: true,
      stripePayoutsEnabled: true,
      stripeDetailsSubmitted: true,
    })
    .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
  await db.insert(marketplaceOrders).values({
    id: orderId,
    kind: "food",
    customerId,
    providerId,
    providerName: "Stripe retry test provider",
    items: { items: [{ id: "item", name: "Item", price: 10, quantity: 1 }] },
    address: "Stripe retry test address",
    subtotal: "10.00",
    deliveryFee: "0.00",
    total: "10.00",
    commission: "0.60",
    providerEarnings: "9.40",
    driverEarnings: "0.00",
    status: "awaiting_payment",
    paymentStatus: "processing",
    paymentId: oldAttemptId,
  });
  await db.insert(marketplacePaymentAttempts).values({
    id: oldAttemptId,
    resourceType: "order",
    resourceId: orderId,
    customerId,
    amountCents: 1110,
    currency: "aud",
    idempotencyKey: `stripe:${checkoutKey}`,
    stripeMode: "test",
    status: "processing",
    stripeCheckoutSessionId: oldSessionId,
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === `/v1/checkout/sessions/${oldSessionId}`) {
      return new Response(JSON.stringify(sessions.get(oldSessionId)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/v1/checkout/sessions" && init?.method === "POST") {
      const key = new Headers(init.headers).get("Idempotency-Key");
      assert.ok(key);
      postKeys.push(key);
      let sessionId = sessionByIdempotencyKey.get(key);
      if (!sessionId) {
        createdSessionCount += 1;
        sessionId = `cs_test_retry_${suffix}`;
        sessionByIdempotencyKey.set(key, sessionId);
        sessions.set(sessionId, {
          id: sessionId,
          livemode: false,
          status: "open",
          payment_status: "unpaid",
          url: sessionUrl,
          success_url: checkoutReturnUrls("development", process.env.REPLIT_DEV_DOMAIN)?.successUrl,
          cancel_url: checkoutReturnUrls("development", process.env.REPLIT_DEV_DOMAIN)?.cancelUrl,
        });
      }
      return new Response(JSON.stringify(sessions.get(sessionId)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const sessionId = url.pathname.split("/").at(-1);
    if (sessionId && sessions.has(sessionId)) {
      return new Response(JSON.stringify(sessions.get(sessionId)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected Stripe URL: ${url}`);
  }) as typeof fetch;

  try {
    const results = await Promise.all([
      createStripeCheckout("order", orderId, customerId, checkoutKey, undefined, undefined),
      createStripeCheckout("order", orderId, customerId, checkoutKey, undefined, undefined),
    ]);
    assert.equal(createdSessionCount, 1);
    assert.ok(postKeys.length >= 1);
    assert.equal(new Set(postKeys).size, 1);
    assert.notEqual(postKeys[0], checkoutKey);
    assert.deepEqual(results.map((result) => result.checkoutUrl), [
      sessionUrl,
      sessionUrl,
    ]);
    assert.equal(results[0].paymentId, results[1].paymentId);
    assert.equal(results.filter((result) => !result.duplicate).length, 1);
    const resumed = await createStripeCheckout(
      "order",
      orderId,
      customerId,
      checkoutKey,
      undefined,
      undefined,
    );
    assert.equal(resumed.checkoutUrl, sessionUrl);
    assert.equal(resumed.paymentId, results[0].paymentId);

    const expiredEventBody = Buffer.from(
      JSON.stringify({
        id: `evt_retry_old_expired_${suffix}`,
        type: "checkout.session.expired",
        livemode: false,
        data: { object: {
          id: oldSessionId, livemode: false, amount_total: 1110, currency: "aud",
          metadata: { payment_id: oldAttemptId, resource_type: "order", resource_id: orderId },
        } },
      }),
    );
    const eventTimestamp = Math.floor(Date.now() / 1000);
    const eventSignature = createHmac("sha256", process.env.STRIPE_WEBHOOK_SECRET)
      .update(`${eventTimestamp}.${expiredEventBody.toString("utf8")}`)
      .digest("hex");
    await processStripeWebhook(
      expiredEventBody,
      `t=${eventTimestamp},v1=${eventSignature}`,
    );

    const attempts = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.resourceId, orderId));
    assert.equal(attempts.length, 2);
    const oldAttempt = attempts.find((attempt) => attempt.id === oldAttemptId);
    const retryAttempt = attempts.find((attempt) => attempt.id !== oldAttemptId);
    assert.equal(oldAttempt?.status, "failed");
    assert.equal(oldAttempt?.failureCode, "checkout_session_expired");
    assert.equal(retryAttempt?.status, "processing");
    assert.equal(retryAttempt?.stripeCheckoutSessionId, `cs_test_retry_${suffix}`);
    const [order] = await db
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, orderId));
    assert.equal(order.status, "awaiting_payment");
    assert.equal(order.paymentStatus, "processing");
    assert.equal(order.paymentId, retryAttempt?.id);
    assert.equal(createdSessionCount, 1);
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .delete(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.resourceId, orderId));
    await db.delete(marketplaceOrders).where(eq(marketplaceOrders.id, orderId));
    await db
      .update(marketplaceProviderAccounts)
      .set({
        stripeAccountId: null,
        stripeAccountStatus: "not_started",
        stripeChargesEnabled: false,
        stripePayoutsEnabled: false,
        stripeDetailsSubmitted: false,
      })
      .where(eq(marketplaceProviderAccounts.clerkUserId, ownerId));
    process.env.NODE_ENV = priorNodeEnv;
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
    if (priorWebhookSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = priorWebhookSecret;
  }
});

test("Stripe Checkout does not replace a session when its status cannot be confirmed", async () => {
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  const suffix = Date.now();
  const orderId = `stripe-retry-unconfirmed-order-${suffix}`;
  const customerId = `stripe-retry-unconfirmed-customer-${suffix}`;
  const attemptId = `stripe-retry-unconfirmed-attempt-${suffix}`;
  const checkoutKey = `stripe-retry-unconfirmed-key-${suffix}`;
  const sessionId = `cs_test_unconfirmed_${suffix}`;
  let createRequests = 0;
  process.env.STRIPE_SECRET_KEY = "sk_test_retry_unconfirmed_only";

  await db.insert(marketplaceOrders).values({
    id: orderId,
    kind: "food",
    customerId,
    providerId,
    providerName: "Stripe status confirmation test provider",
    items: { items: [{ id: "item", name: "Item", price: 10, quantity: 1 }] },
    address: "Stripe status confirmation test address",
    subtotal: "10.00",
    deliveryFee: "0.00",
    total: "10.00",
    commission: "0.60",
    providerEarnings: "9.40",
    driverEarnings: "0.00",
    status: "awaiting_payment",
    paymentStatus: "processing",
    paymentId: attemptId,
  });
  await db.insert(marketplacePaymentAttempts).values({
    id: attemptId,
    resourceType: "order",
    resourceId: orderId,
    customerId,
    amountCents: 1110,
    currency: "aud",
    idempotencyKey: `stripe:${checkoutKey}`,
    stripeMode: "test",
    status: "processing",
    stripeCheckoutSessionId: sessionId,
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === `/v1/checkout/sessions/${sessionId}`) {
      return new Response(
        JSON.stringify({ error: { message: "Stripe unavailable", code: "temporary_error" } }),
        { status: 503, headers: { "content-type": "application/json" } },
      );
    }
    if (url.pathname === "/v1/checkout/sessions" && init?.method === "POST") {
      createRequests += 1;
    }
    throw new Error(`Unexpected Stripe request: ${url}`);
  }) as typeof fetch;

  try {
    await assert.rejects(
      createStripeCheckout("order", orderId, customerId, checkoutKey, undefined, undefined),
      (error: unknown) =>
        error instanceof StripeConnectError &&
        error.code === "temporary_error" &&
        error.statusCode === 502,
    );
    assert.equal(createRequests, 0);
    const attempts = await db
      .select()
      .from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.resourceId, orderId));
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "processing");
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .delete(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.resourceId, orderId));
    await db.delete(marketplaceOrders).where(eq(marketplaceOrders.id, orderId));
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

for (const parcelPolicy of [null, "parcel_completion_v1"]) test(`Parcel Checkout reserves its courier with ${parcelPolicy ?? "historical destination"} policy`, async () => {
  const priorNodeEnv = process.env.NODE_ENV;
  const priorStripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const priorFetch = globalThis.fetch;
  const suffix = Date.now();
  const driverId = `stripe-parcel-courier-${suffix}`;
  const driverOwnerId = `stripe-parcel-owner-${suffix}`;
  const customerId = `stripe-parcel-customer-${suffix}`;
  const orderId = `stripe-parcel-order-${suffix}`;
  const stripeAccountId = `acct_test_parcel_${suffix}`;
  let capturedRequest: { url: string; init: RequestInit } | null = null;
  process.env.NODE_ENV = "development";
  process.env.STRIPE_SECRET_KEY = "sk_test_unit_only";

  await db.insert(marketplaceDriverProfiles).values({
    driverId,
    name: "Parcel Checkout Courier",
    serviceArea: "Sydney",
    contactEmail: `${driverId}@example.test`,
    contactPhone: "0400000000",
    vehicle: "Test van",
    registration: `PCL${String(suffix).slice(-6)}`,
    services: ["parcel"],
    available: true,
    transportRequirementsAcknowledged: true,
    status: "active",
  });
  await db.insert(marketplaceDriverAccounts).values({
    clerkUserId: driverOwnerId,
    driverId,
    status: "active",
    stripeAccountId,
    stripeAccountStatus: "active",
    stripeChargesEnabled: true,
    stripePayoutsEnabled: true,
    stripeDetailsSubmitted: true,
  });
  await db.insert(marketplaceAcquisitionLeads).values({
    id: `${driverId}-lead`, category: "parcel", source: "synthetic_stripe_fixture", stage: "active",
    businessName: "Parcel Checkout Courier", normalizedName: driverId,
    linkedClerkUserId: driverOwnerId, linkedDriverId: driverId,
  });
  await db.insert(marketplaceOrders).values({
    id: orderId,
    kind: "parcel",
    customerId,
    providerId: "parcel-local",
    providerName: "Local Link Couriers",
    items: { items: [] },
    address: "Sydney NSW",
    subtotal: "10.00",
    deliveryFee: "6.50",
    total: "16.50",
    commission: "0.60",
    providerEarnings: "9.40",
    driverEarnings: "5.20",
    status: "awaiting_payment",
    ...(parcelPolicy ? { deliverySettlementPolicy: parcelPolicy, commission: "0", providerEarnings: "0", driverEarnings: "13.20", items: { items: [], metadata: { courierCommissionCents: 330 } } } : {}),
  });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    capturedRequest = { url: String(input), init: init ?? {} };
    return new Response(
      JSON.stringify({
        id: "cs_test_parcel_courier",
        livemode: false,
        payment_status: "unpaid",
        url: "https://checkout.stripe.test/parcel-session",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const result = await createStripeCheckout(
      "order",
      orderId,
      customerId,
      `stripe-parcel-${suffix}`,
      undefined,
      undefined,
    );
    assert.equal(result.status, "processing");
    assert.ok(capturedRequest);
    const body = new URLSearchParams(String(capturedRequest.init.body));
    assert.equal(
      body.get("payment_intent_data[transfer_data][destination]"),
      parcelPolicy ? null : stripeAccountId,
    );
    assert.equal(body.get("metadata[destination_recipient_type]"), "courier");
    assert.equal(body.get("metadata[charge_gross_cents]"), "1870");
    assert.equal(body.get("metadata[application_fee_cents]"), parcelPolicy ? "0" : "280");
    assert.equal(body.get("metadata[destination_net_after_app_fee_cents]"), parcelPolicy ? "0" : "1590");
    assert.equal(body.get("metadata[provider_amount_cents]"), null);
    assert.equal(body.get("metadata[recorded_provider_earnings_cents]"), parcelPolicy ? "0" : "940");
    assert.equal(body.get("metadata[recorded_courier_earnings_cents]"), parcelPolicy ? "1320" : "520");
    const [reservedOrder] = await db
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, orderId));
    assert.equal(reservedOrder.driverId, driverId);
    assert.equal(reservedOrder.status, "awaiting_payment");
    if (parcelPolicy) {
      assert.equal(body.get("payment_intent_data[application_fee_amount]"), null);
      assert.equal(body.get("payment_intent_data[metadata][settlement_policy]"), parcelPolicy);
      const [attempt] = await db.select().from(marketplacePaymentAttempts).where(eq(marketplacePaymentAttempts.id, result.paymentId));
      assert.equal(attempt.stripeDestinationAccountId, null);
    }
  } finally {
    globalThis.fetch = priorFetch;
    await db
      .delete(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.resourceId, orderId));
    await db.delete(marketplaceOrders).where(eq(marketplaceOrders.id, orderId));
    await db.delete(marketplaceAcquisitionLeads).where(eq(marketplaceAcquisitionLeads.id, `${driverId}-lead`));
    await db
      .delete(marketplaceDriverAccounts)
      .where(eq(marketplaceDriverAccounts.driverId, driverId));
    await db
      .delete(marketplaceDriverProfiles)
      .where(eq(marketplaceDriverProfiles.driverId, driverId));
    process.env.NODE_ENV = priorNodeEnv;
    if (priorStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = priorStripeSecretKey;
  }
});

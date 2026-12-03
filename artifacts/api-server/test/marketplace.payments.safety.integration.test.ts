import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { eq, inArray } from "drizzle-orm";
import app from "../src/app";
import { fakeWebhookSignature } from "../src/lib/marketplace-payments";
import {
  db,
  marketplaceOrders,
  marketplacePaymentAttempts,
  marketplacePaymentDisputes,
  marketplacePaymentEvents,
  marketplacePaymentReconciliations,
  marketplacePaymentRepairs,
  marketplacePaymentRetries,
  marketplacePayoutRecipients,
  marketplacePayouts,
  marketplaceRefunds,
  marketplaceRides,
  pool,
} from "@workspace/db";

type Json = Record<string, any> | any[];
type Order = {
  id: string;
  kind: string;
  providerId: string;
  total: number;
  providerEarnings: number;
  driverEarnings: number;
  paymentStatus: string;
};
type Ride = {
  id: string;
  fare: number;
  paymentStatus: string;
};
type Attempt = {
  id: string;
  amountCents: number;
  status: string;
  authorizationStatus: string;
  captureStatus: string;
  settlementStatus: string;
  failureCode: string | null;
  retryCount: number;
  taxRateBps: number;
  taxCents: number;
};
type Bootstrap = {
  commission: number;
  restaurants: Array<{ id: string; name: string; deliveryFee: number }>;
  pharmacies: Array<{ id: string; name: string; deliveryFee: number }>;
  marketplaceProviders: Array<{
    id: string;
    name: string;
    kind: string;
    deliveryFee: number;
  }>;
  menu: Array<{
    id: string;
    restaurantId: string;
    name: string;
    price: number;
  }>;
  products: Array<{
    id: string;
    pharmacyId?: string;
    name: string;
    price: number;
  }>;
  marketplaceItems: Array<{
    id: string;
    name: string;
    kind: string;
    providerId: string;
    price: number;
  }>;
};

const prefix = `payment-safety-${Date.now()}`;
const adminHeaders = {
  "x-test-user-id": `${prefix}-admin`,
  "x-test-role": "admin",
};
const createdOrderIds: string[] = [];
const createdRideIds: string[] = [];
const paymentIds: string[] = [];
const recipientIds: string[] = [];
const reconciliationIds: string[] = [];
const repairResourceIds: string[] = [];
let server: Server;
let baseUrl = "";
let bootstrap: Bootstrap;

function auth(userId: string) {
  return { "x-test-user-id": userId };
}

function json(value: unknown, headers: Record<string, string>) {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(value),
  };
}

function patchJson(value: unknown, headers: Record<string, string>) {
  return {
    method: "PATCH",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(value),
  };
}

async function request<T extends Json>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      "x-test-user-id": `${prefix}-default`,
      ...(options.headers ?? {}),
    },
  });
  const body = (await response.json()) as T;
  assert.equal(
    response.ok,
    true,
    `${options.method ?? "GET"} ${path} returned ${response.status}: ${JSON.stringify(body)}`,
  );
  return body;
}

async function raw<T extends Json>(
  path: string,
  options: RequestInit = {},
): Promise<{ status: number; body: T }> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      "x-test-user-id": `${prefix}-default`,
      ...(options.headers ?? {}),
    },
  });
  return { status: response.status, body: (await response.json()) as T };
}

function orderInput(kind: string) {
  if (kind === "food") {
    const provider = bootstrap.restaurants[0];
    const item = bootstrap.menu.find(
      (candidate) => candidate.restaurantId === provider?.id,
    );
    assert.ok(provider && item);
    return { provider, item };
  }
  if (kind === "pharmacy") {
    const provider = bootstrap.pharmacies[0];
    const item =
      bootstrap.products.find(
        (candidate) => !candidate.pharmacyId || candidate.pharmacyId === provider?.id,
      ) ?? bootstrap.products[0];
    assert.ok(provider && item);
    return { provider, item };
  }
  const provider = bootstrap.marketplaceProviders.find(
    (candidate) => candidate.kind === kind,
  );
  const item = bootstrap.marketplaceItems.find(
    (candidate) =>
      candidate.kind === kind && candidate.providerId === provider?.id,
  );
  assert.ok(provider && item, `Missing ${kind} test catalog`);
  return { provider, item };
}

async function createOrder(kind: string, customerId: string) {
  const { provider, item } = orderInput(kind);
  const order = await request<Order>(
    "/api/orders",
    json(
      {
        kind,
        providerId: provider.id,
        providerName: provider.name,
        items: [{ id: item.id, name: item.name, price: item.price, quantity: 1 }],
        address: "Payment safety address",
        deliveryFee: provider.deliveryFee,
        ...(kind === "parcel"
          ? {
              pickupAddress: "Payment safety pickup",
              deliveryAddress: "Payment safety drop-off",
              description: "Payment safety parcel",
              parcelSize: "small",
            }
          : {}),
        ...(kind === "laundry"
          ? { pickupAddress: "Payment safety laundry pickup" }
          : {}),
        ...(kind === "trades"
          ? {
              description: "Payment safety repair",
              tradeCategory: "Electrician",
            }
          : {}),
      },
      auth(customerId),
    ),
  );
  createdOrderIds.push(order.id);
  return order;
}

async function createRide(customerId: string) {
  const ride = await request<Ride>(
    "/api/rides",
    json(
      {
        pickup: "Payment safety pickup",
        destination: "Payment safety destination",
        distance: 4,
        duration: "12 mins",
        fare: 999,
      },
      auth(customerId),
    ),
  );
  createdRideIds.push(ride.id);
  return ride;
}

async function checkout(
  resourceType: "order" | "ride",
  resourceId: string,
  customerId: string,
  key: string,
  simulation: Record<string, unknown> = {},
) {
  const body = await request<{ attempt: Attempt; duplicate: boolean }>(
    "/api/test/payments/checkout",
    json(
      {
        resourceType,
        resourceId,
        idempotencyKey: key,
        outcome: "success",
        ...simulation,
      },
      auth(customerId),
    ),
  );
  if (!body.duplicate && !paymentIds.includes(body.attempt.id)) {
    paymentIds.push(body.attempt.id);
  }
  return body;
}

async function webhook(
  paymentId: string,
  eventId: string,
  eventType:
    | "payment_authorized"
    | "payment_captured"
    | "payment_settled"
    | "payment_succeeded"
    | "payment_failed"
    | "payment_processing"
    | "payment_disputed",
  sequence = 0,
) {
  return request<{ payment: Attempt; duplicate: boolean }>(
    `/api/test/payments/${paymentId}/webhook`,
    json(
      { eventId, eventType, sequence },
      {
        ...adminHeaders,
        "x-fake-webhook-signature": fakeWebhookSignature(
          paymentId,
          eventId,
          eventType,
          sequence,
        ),
      },
    ),
  );
}

async function createRecipient(
  recipientType: "provider" | "courier",
  recipientId: string,
) {
  const recipient = await request<{ id: string }>(
    "/api/test/payment-recipients",
    json(
      {
        recipientType,
        recipientId,
        ownerId: `${prefix}-${recipientType}-owner`,
        status: "active",
      },
      adminHeaders,
    ),
  );
  recipientIds.push(recipient.id);
  return recipient;
}

before(async () => {
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
  bootstrap = await request<Bootstrap>("/api/bootstrap");
});

after(async () => {
  const allResourceIds = [
    ...createdOrderIds,
    ...createdRideIds,
    ...repairResourceIds,
  ];
  if (allResourceIds.length) {
    await db
      .delete(marketplacePaymentRepairs)
      .where(inArray(marketplacePaymentRepairs.resourceId, allResourceIds));
  }
  if (paymentIds.length) {
    await db
      .delete(marketplacePaymentDisputes)
      .where(inArray(marketplacePaymentDisputes.paymentId, paymentIds));
    await db
      .delete(marketplacePaymentRetries)
      .where(inArray(marketplacePaymentRetries.paymentId, paymentIds));
    await db
      .delete(marketplacePaymentEvents)
      .where(inArray(marketplacePaymentEvents.paymentId, paymentIds));
    await db
      .delete(marketplaceRefunds)
      .where(inArray(marketplaceRefunds.paymentId, paymentIds));
    await db
      .delete(marketplacePayouts)
      .where(inArray(marketplacePayouts.paymentId, paymentIds));
    await db
      .delete(marketplacePaymentAttempts)
      .where(inArray(marketplacePaymentAttempts.id, paymentIds));
  }
  if (recipientIds.length) {
    await db
      .delete(marketplacePayoutRecipients)
      .where(inArray(marketplacePayoutRecipients.id, recipientIds));
  }
  if (reconciliationIds.length) {
    await db
      .delete(marketplacePaymentReconciliations)
      .where(inArray(marketplacePaymentReconciliations.id, reconciliationIds));
  }
  if (createdRideIds.length) {
    await db
      .delete(marketplaceRides)
      .where(inArray(marketplaceRides.id, createdRideIds));
  }
  if (createdOrderIds.length) {
    await db
      .delete(marketplaceOrders)
      .where(inArray(marketplaceOrders.id, createdOrderIds));
  }
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await pool.end();
});

test("covers authorization, capture, settlement, failures, and service-specific commission across all eight services", async () => {
  assert.equal(bootstrap.commission, 14);
  const customer = `${prefix}-eight-services`;
  for (const kind of [
    "food",
    "pharmacy",
    "grocery",
    "parcel",
    "laundry",
    "trades",
    "shopping",
  ]) {
    const order = await createOrder(kind, customer);
    const [storedOrder] = await db
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, order.id));
    assert.ok(storedOrder);
    if (kind === "parcel") {
      assert.equal(storedOrder.deliverySettlementPolicy, "parcel_completion_v1");
      assert.equal(Number(storedOrder.commission), 0, "Transport-only Parcel has no merchant commission");
      assert.equal(Number(storedOrder.providerEarnings), 0);
      const serviceCents = Math.round(Number(storedOrder.total) * 100);
      const courierCommission = Math.round(serviceCents * 0.2);
      assert.equal(Math.round(Number(storedOrder.driverEarnings) * 100), serviceCents - courierCommission);
      assert.equal((storedOrder.items as { metadata: { courierCommissionCents: number } }).metadata.courierCommissionCents, courierCommission);
    } else {
      assert.equal(
        Number(storedOrder.commission),
        Math.round(Number(storedOrder.subtotal) * (bootstrap.commission / 100) * 100) / 100,
        `${kind} commission must exclude delivery and the customer fee`,
      );
    }
    const payment = await checkout(
      "order",
      order.id,
      customer,
      `${prefix}-${kind}-checkout`,
    );
    assert.equal(payment.attempt.amountCents, Math.round(order.total * 100));
    assert.equal(payment.attempt.authorizationStatus, "authorized");
    assert.equal(payment.attempt.captureStatus, "captured");
    assert.equal(payment.attempt.settlementStatus, "settled");
  }
  const ride = await createRide(customer);
  const ridePayment = await checkout(
    "ride",
    ride.id,
    customer,
    `${prefix}-ride-checkout`,
  );
  assert.equal(ridePayment.attempt.amountCents, Math.round(ride.fare * 100));

  const authorizationOrder = await createOrder("food", customer);
  const authorizationFailure = await checkout(
    "order",
    authorizationOrder.id,
    customer,
    `${prefix}-authorization-failure`,
    { outcome: "failure", authorizationOutcome: "failure" },
  );
  assert.equal(authorizationFailure.attempt.authorizationStatus, "declined");
  assert.equal(authorizationFailure.attempt.captureStatus, "not_started");
  assert.equal(authorizationFailure.attempt.failureCode, "authorization_declined");

  const captureOrder = await createOrder("food", customer);
  const captureFailure = await checkout(
    "order",
    captureOrder.id,
    customer,
    `${prefix}-capture-failure`,
    { captureOutcome: "failure" },
  );
  assert.equal(captureFailure.attempt.captureStatus, "failed");
  assert.equal(captureFailure.attempt.failureCode, "capture_failed");

  const settlementOrder = await createOrder("food", customer);
  const settlementFailure = await checkout(
    "order",
    settlementOrder.id,
    customer,
    `${prefix}-settlement-failure`,
    { settlementOutcome: "failure" },
  );
  assert.equal(settlementFailure.attempt.settlementStatus, "failed");
  assert.equal(settlementFailure.attempt.failureCode, "settlement_failed");
});

test("verifies webhook signatures and preserves terminal state under out-of-order delivery", async () => {
  const customer = `${prefix}-webhook-customer`;
  const order = await createOrder("food", customer);
  const payment = await checkout(
    "order",
    order.id,
    customer,
    `${prefix}-webhook-payment`,
    { outcome: "processing" },
  );
  const invalid = await raw(
    `/api/test/payments/${payment.attempt.id}/webhook`,
    json(
      {
        eventId: `${prefix}-invalid-signature`,
        eventType: "payment_settled",
        sequence: 3,
      },
      { ...adminHeaders, "x-fake-webhook-signature": "invalid" },
    ),
  );
  assert.equal(invalid.status, 400);

  const settled = await webhook(
    payment.attempt.id,
    `${prefix}-settled-first`,
    "payment_settled",
    3,
  );
  assert.equal(settled.payment.status, "paid");
  const authorizedLate = await webhook(
    payment.attempt.id,
    `${prefix}-authorized-late`,
    "payment_authorized",
    1,
  );
  assert.equal(authorizedLate.payment.status, "paid");
  assert.equal(authorizedLate.payment.settlementStatus, "settled");
  const capturedLate = await webhook(
    payment.attempt.id,
    `${prefix}-captured-late`,
    "payment_captured",
    2,
  );
  assert.equal(capturedLate.payment.status, "paid");
  assert.equal(capturedLate.payment.settlementStatus, "settled");
});

test("records retry backoff and recovers from a transient provider failure", async () => {
  const customer = `${prefix}-retry-customer`;
  const order = await createOrder("pharmacy", customer);
  const failed = await checkout(
    "order",
    order.id,
    customer,
    `${prefix}-retry-payment`,
    { outcome: "failure" },
  );
  const transient = await request<{
    retry: {
      attemptNumber: number;
      backoffSeconds: number;
      nextRetryAt: string;
      status: string;
    };
  }>(
    `/api/test/payments/${failed.attempt.id}/retry`,
    json(
      {
        idempotencyKey: `${prefix}-retry-1`,
        outcome: "transient_failure",
      },
      adminHeaders,
    ),
  );
  assert.equal(transient.retry.attemptNumber, 1);
  assert.equal(transient.retry.backoffSeconds, 1);
  assert.equal(transient.retry.status, "transient_failed");
  assert.equal(new Date(transient.retry.nextRetryAt).getTime() > Date.now(), true);
  const recovered = await request<{
    retry: {
      attemptNumber: number;
      backoffSeconds: number;
      nextRetryAt: string;
      status: string;
    };
  }>(
    `/api/test/payments/${failed.attempt.id}/retry`,
    json(
      { idempotencyKey: `${prefix}-retry-2`, outcome: "success" },
      adminHeaders,
    ),
  );
  assert.equal(recovered.retry.attemptNumber, 2);
  assert.equal(recovered.retry.backoffSeconds, 2);
  assert.equal(recovered.retry.status, "recovered");
  const [attempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, failed.attempt.id));
  assert.equal(attempt?.status, "paid");
  assert.equal(attempt?.amountCents, Math.round(order.total * 100));
});

test("holds paid order/ride cancellation for Admin review without automatic refunds", async () => {
  const customer = `${prefix}-cancellation-customer`;
  const order = await createOrder("grocery", customer);
  const orderPayment = await checkout("order", order.id, customer, `${prefix}-order-cancel-payment`);
  const cancelledOrder = await raw<{ error: string }>(
    `/api/orders/${order.id}/status`,
    patchJson({ status: "cancelled" }, auth(customer)),
  );
  assert.equal(cancelledOrder.status, 409);
  assert.match(cancelledOrder.body.error, /admin (refund )?review/i);

  const ride = await createRide(customer);
  const ridePayment = await checkout("ride", ride.id, customer, `${prefix}-ride-cancel-payment`);
  const cancelledRide = await raw<{ error: string }>(
    `/api/rides/${ride.id}/status`,
    patchJson({ status: "cancelled" }, auth(customer)),
  );
  assert.equal(cancelledRide.status, 409);
  assert.match(cancelledRide.body.error, /admin (refund )?review/i);
  for (const [type, id, payment] of [
    ["order", order.id, orderPayment],
    ["ride", ride.id, ridePayment],
  ] as const) {
    const [attempt] = await db.select().from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, payment.attempt.id));
    assert.equal(attempt.status, "paid");
    assert.equal((await db.select().from(marketplaceRefunds)
      .where(eq(marketplaceRefunds.paymentId, attempt.id))).length, 0);
    const deniedRefund = await raw(
      `/api/test/payments/${attempt.id}/refund`,
      json({ idempotencyKey: `${prefix}-${type}-unowned-refund`, reason: "Unprivileged request" }, auth(customer)),
    );
    assert.equal(deniedRefund.status, 404, "Non-admin refund endpoints must remain concealed");
    const reviewedRefund = await request<{ refund: { amountCents: number } }>(
      `/api/test/payments/${attempt.id}/refund`,
      json({ idempotencyKey: `${prefix}-${type}-reviewed-refund`, reason: "Admin-reviewed TEST cancellation" }, adminHeaders),
    );
    assert.equal(reviewedRefund.refund.amountCents, attempt.amountCents);
    const [resource] = type === "order"
      ? await db.select().from(marketplaceOrders).where(eq(marketplaceOrders.id, id))
      : await db.select().from(marketplaceRides).where(eq(marketplaceRides.id, id));
    assert.equal(resource.paymentStatus, "refunded");
  }
});

test("blocks disputed payouts and resolves won and lost chargebacks with accounting", async () => {
  const customer = `${prefix}-dispute-customer`;
  const lostOrder = await createOrder("laundry", customer);
  const lostPayment = await checkout(
    "order",
    lostOrder.id,
    customer,
    `${prefix}-lost-dispute-payment`,
  );
  await db
    .update(marketplaceOrders)
    .set({ status: "completed" })
    .where(eq(marketplaceOrders.id, lostOrder.id));
  await webhook(
    lostPayment.attempt.id,
    `${prefix}-lost-dispute-event`,
    "payment_disputed",
  );
  const blocked = await raw(
    `/api/test/payments/${lostPayment.attempt.id}/payout`,
    json(
      {
        idempotencyKey: `${prefix}-blocked-dispute-payout`,
        recipientType: "provider",
      },
      adminHeaders,
    ),
  );
  assert.equal(blocked.status, 400);
  const lost = await request<{ refundId: string }>(
    `/api/test/payments/${lostPayment.attempt.id}/dispute/resolve`,
    json(
      { idempotencyKey: `${prefix}-lost-resolution`, resolution: "lost" },
      adminHeaders,
    ),
  );
  assert.ok(lost.refundId);

  const wonOrder = await createOrder("shopping", customer);
  const wonPayment = await checkout(
    "order",
    wonOrder.id,
    customer,
    `${prefix}-won-dispute-payment`,
  );
  await webhook(
    wonPayment.attempt.id,
    `${prefix}-won-dispute-event`,
    "payment_disputed",
  );
  await request(
    `/api/test/payments/${wonPayment.attempt.id}/dispute/resolve`,
    json(
      { idempotencyKey: `${prefix}-won-resolution`, resolution: "won" },
      adminHeaders,
    ),
  );
  const [wonAttempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, wonPayment.attempt.id));
  assert.equal(wonAttempt?.status, "paid");
});

test("prorates earnings after partial refunds and retries failed provider transfers", async () => {
  const customer = `${prefix}-transfer-customer`;
  const order = await createOrder("food", customer);
  const payment = await checkout(
    "order",
    order.id,
    customer,
    `${prefix}-transfer-payment`,
  );
  const [storedOrder] = await db
    .select()
    .from(marketplaceOrders)
    .where(eq(marketplaceOrders.id, order.id));
  assert.ok(storedOrder);
  const driverId = `${prefix}-transfer-driver`;
  await db
    .update(marketplaceOrders)
    .set({
      status: "completed",
      driver: { id: driverId, firstName: "Payment Safety Courier" },
    })
    .where(eq(marketplaceOrders.id, order.id));
  await createRecipient("provider", order.providerId);
  await createRecipient("courier", driverId);

  const partialAmount = Math.floor(payment.attempt.amountCents / 4);
  await request(
    `/api/test/payments/${payment.attempt.id}/refund`,
    json(
      {
        idempotencyKey: `${prefix}-earnings-partial-refund`,
        amountCents: partialAmount,
        reason: "partial service adjustment",
      },
      adminHeaders,
    ),
  );
  const remainingRatio =
    (payment.attempt.amountCents - partialAmount) / payment.attempt.amountCents;
  const failedTransfer = await request<{
    payout: { status: string; failureCode: string; attemptNumber: number };
  }>(
    `/api/test/payments/${payment.attempt.id}/payout`,
    json(
      {
        idempotencyKey: `${prefix}-provider-transfer-failed`,
        recipientType: "provider",
        outcome: "failure",
      },
      adminHeaders,
    ),
  );
  assert.equal(failedTransfer.payout.failureCode, "payout_provider_failed");
  assert.equal(failedTransfer.payout.attemptNumber, 1);
  const providerRetry = await request<{
    payout: {
      amountCents: number;
      status: string;
      attemptNumber: number;
      settlementStatus: string;
    };
  }>(
    `/api/test/payments/${payment.attempt.id}/payout`,
    json(
      {
        idempotencyKey: `${prefix}-provider-transfer-retry`,
        recipientType: "provider",
        outcome: "success",
      },
      adminHeaders,
    ),
  );
  assert.equal(providerRetry.payout.attemptNumber, 2);
  assert.equal(providerRetry.payout.settlementStatus, "settled");
  assert.equal(
    providerRetry.payout.amountCents,
    Math.round(
      Math.round(Number(storedOrder.providerEarnings) * 100) * remainingRatio,
    ),
  );
  const courierPayout = await request<{
    payout: { amountCents: number; settlementStatus: string };
  }>(
    `/api/test/payments/${payment.attempt.id}/payout`,
    json(
      {
        idempotencyKey: `${prefix}-courier-transfer`,
        recipientType: "courier",
        outcome: "success",
      },
      adminHeaders,
    ),
  );
  assert.equal(courierPayout.payout.settlementStatus, "settled");
  assert.equal(
    courierPayout.payout.amountCents,
    Math.round(
      Math.round(Number(storedOrder.driverEarnings) * 100) * remainingRatio,
    ),
  );
});

test("detects and repairs amount, settlement, pointer, tax, and orphan discrepancies", async () => {
  const customer = `${prefix}-reconciliation-customer`;
  const order = await createOrder("parcel", customer);
  const payment = await checkout(
    "order",
    order.id,
    customer,
    `${prefix}-reconciliation-payment`,
  );
  await db
    .update(marketplacePaymentAttempts)
    .set({
      amountCents: payment.attempt.amountCents + 111,
      settlementStatus: "pending",
      taxRateBps: 1000,
      taxCents: 1,
    })
    .where(eq(marketplacePaymentAttempts.id, payment.attempt.id));
  await db
    .update(marketplaceOrders)
    .set({ paymentId: null, paymentStatus: "paid" })
    .where(eq(marketplaceOrders.id, order.id));

  const orphanPaymentId = `${prefix}-orphan-payment`;
  const orphanResourceId = `${prefix}-missing-service`;
  paymentIds.push(orphanPaymentId);
  repairResourceIds.push(orphanResourceId);
  await db.insert(marketplacePaymentAttempts).values({
    id: orphanPaymentId,
    resourceType: "order",
    resourceId: orphanResourceId,
    customerId: customer,
    amountCents: 5000,
    idempotencyKey: `${prefix}-orphan-payment-key`,
    status: "paid",
    authorizationStatus: "authorized",
    captureStatus: "captured",
    settlementStatus: "settled",
    providerReference: `${prefix}-orphan-provider-ref`,
  });
  const orphanPayoutId = `${prefix}-orphan-payout`;
  await db.insert(marketplacePayouts).values({
    id: orphanPayoutId,
    paymentId: payment.attempt.id,
    resourceType: "order",
    resourceId: orphanResourceId,
    recipientType: "provider",
    recipientId: `${prefix}-orphan-recipient`,
    amountCents: 100,
    idempotencyKey: `${prefix}-orphan-payout-key`,
    status: "succeeded",
    providerReference: `${prefix}-orphan-transfer`,
    settlementStatus: "settled",
  });

  const reconciliation = await request<{
    recordId: string;
    discrepancies: Array<{ code: string }>;
  }>(
    "/api/test/payments/reconciliation",
    { method: "POST", headers: adminHeaders },
  );
  reconciliationIds.push(reconciliation.recordId);
  const codes = new Set(reconciliation.discrepancies.map(({ code }) => code));
  for (const code of [
    "payment_amount_mismatch",
    "payment_settlement_mismatch",
    "payment_pointer_mismatch",
    "tax_reconciliation_mismatch",
    "orphan_payment",
    "orphan_payout",
  ]) {
    assert.equal(codes.has(code), true, `Missing ${code}`);
  }

  const repairs = [
    {
      issueCode: "payment_amount_mismatch",
      action: "repair_payment_amount",
      resourceType: "order",
      resourceId: order.id,
      paymentId: payment.attempt.id,
    },
    {
      issueCode: "payment_settlement_mismatch",
      action: "repair_payment_settlement",
      resourceType: "order",
      resourceId: order.id,
      paymentId: payment.attempt.id,
    },
    {
      issueCode: "payment_pointer_mismatch",
      action: "repair_payment_pointer",
      resourceType: "order",
      resourceId: order.id,
      paymentId: payment.attempt.id,
    },
    {
      issueCode: "orphan_payout",
      action: "remove_orphan_payout",
      resourceId: orphanResourceId,
      payoutId: orphanPayoutId,
    },
  ];
  for (const [index, repair] of repairs.entries()) {
    await request(
      `/api/test/payments/reconciliation/${reconciliation.recordId}/repair`,
      json(
        {
          ...repair,
          idempotencyKey: `${prefix}-repair-${index}`,
        },
        adminHeaders,
      ),
    );
  }
  await db
    .delete(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, orphanPaymentId));
  const repaired = await request<{
    recordId: string;
    status: string;
    discrepancies: unknown[];
  }>(
    "/api/test/payments/reconciliation",
    { method: "POST", headers: adminHeaders },
  );
  reconciliationIds.push(repaired.recordId);
  const remainingTargetedDiscrepancies = (
    repaired.discrepancies as Array<{ resourceId?: string }>
  ).filter(
    ({ resourceId }) =>
      resourceId === order.id || resourceId === orphanResourceId,
  );
  assert.deepEqual(remainingTargetedDiscrepancies, []);
});

test("stress-tests concurrent idempotency and keeps tax/GST scaffolding non-authoritative", async () => {
  const customer = `${prefix}-concurrent-customer`;
  const order = await createOrder("trades", customer);
  const key = `${prefix}-parallel-checkout`;
  const responses = await Promise.all(
    Array.from({ length: 25 }, () =>
      raw<{ attempt: Attempt; duplicate: boolean }>(
        "/api/test/payments/checkout",
        json(
          {
            resourceType: "order",
            resourceId: order.id,
            idempotencyKey: key,
            outcome: "success",
          },
          auth(customer),
        ),
      ),
    ),
  );
  assert.equal(responses.every(({ status }) => status === 201), true);
  const ids = new Set(responses.map(({ body }) => body.attempt.id));
  assert.equal(ids.size, 1);
  paymentIds.push(responses[0]!.body.attempt.id);
  const matchingAttempts = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.idempotencyKey, key));
  assert.equal(matchingAttempts.length, 1);

  const differentKeyOrder = await createOrder("shopping", customer);
  const competing = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      raw<{ attempt?: Attempt; duplicate?: boolean; error?: string }>(
        "/api/test/payments/checkout",
        json(
          {
            resourceType: "order",
            resourceId: differentKeyOrder.id,
            idempotencyKey: `${prefix}-competing-${index}`,
            outcome: "success",
          },
          auth(customer),
        ),
      ),
    ),
  );
  assert.equal(competing.filter(({ status }) => status === 201).length, 1);
  assert.equal(competing.filter(({ status }) => status === 409).length, 11);
  const winningAttempt = competing.find(({ status }) => status === 201)?.body
    .attempt;
  assert.ok(winningAttempt);
  paymentIds.push(winningAttempt.id);

  const tax = await request<{
    mode: string;
    taxCents: number;
    affectsCharge: boolean;
  }>(
    "/api/test/payments/tax-scaffold",
    json({ amountCents: 10000, taxRateBps: 1000 }, adminHeaders),
  );
  assert.equal(tax.mode, "scaffold_only");
  assert.equal(tax.taxCents, 1000);
  assert.equal(tax.affectsCharge, false);
});
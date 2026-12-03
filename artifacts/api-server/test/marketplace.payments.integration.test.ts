import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";
import app from "../src/app";
import { fakeWebhookSignature } from "../src/lib/marketplace-payments";
import {
  db,
  marketplaceOrders,
  marketplacePaymentAttempts,
  marketplacePaymentDisputes,
  marketplacePaymentEvents,
  marketplacePaymentRepairs,
  marketplacePaymentRetries,
  marketplacePaymentReconciliations,
  marketplacePayoutRecipients,
  marketplacePayouts,
  marketplaceRefunds,
  marketplaceRides,
  marketplaceSettings,
  pool,
} from "@workspace/db";

type Json = Record<string, any> | any[];
type Order = {
  id: string;
  subtotal: number;
  total: number;
  providerId: string;
  providerEarnings?: number;
  driverEarnings?: number;
  paymentStatus: string;
  status: string;
};
type Ride = {
  id: string;
  distance: number;
  fare: number;
  paymentStatus: string;
};

const prefix = `payment-test-${Date.now()}`;
const createdOrderIds: string[] = [];
const createdRideIds: string[] = [];
const paymentIds: string[] = [];
const payoutRecipientIds: string[] = [];
const reconciliationIds: string[] = [];
let server: Server;
let baseUrl = "";
let bootstrap: {
  restaurants: Array<{ id: string; name: string; deliveryFee: number }>;
  menu: Array<{ id: string; restaurantId: string; name: string; price: number }>;
};

function auth(userId: string, role = "customer") {
  return {
    "x-test-user-id": userId,
    ...(role === "admin" ? { "x-test-role": "admin" } : {}),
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

function json(value: unknown, headers: Record<string, string>) {
  return {
    method: "POST",
    headers: { ...headers },
    body: JSON.stringify(value),
  };
}

function patchJson(value: unknown, headers: Record<string, string>) {
  return {
    method: "PATCH",
    headers: { ...headers },
    body: JSON.stringify(value),
  };
}

async function createOrder(customerId: string) {
  const restaurant = bootstrap.restaurants[0];
  const item = bootstrap.menu.find((candidate) => candidate.restaurantId === restaurant?.id);
  assert.ok(restaurant);
  assert.ok(item);
  const order = await request<Order>("/api/orders", {
    ...json(
      {
        kind: "food",
        providerId: restaurant.id,
        providerName: restaurant.name,
        items: [{ id: item.id, name: item.name, price: item.price, quantity: 1 }],
        address: "Payment test address",
        deliveryFee: restaurant.deliveryFee,
      },
      auth(customerId),
    ),
  });
  createdOrderIds.push(order.id);
  return order;
}

async function createRide(customerId: string, distance: number, fare: number) {
  const ride = await request<Ride>("/api/rides", {
    ...json(
      {
        pickup: "Payment test pickup",
        destination: "Payment test destination",
        distance,
        duration: "15 mins",
        fare,
      },
      auth(customerId),
    ),
  });
  createdRideIds.push(ride.id);
  return ride;
}

async function checkout(
  resourceType: "order" | "ride",
  resourceId: string,
  customerId: string,
  idempotencyKey: string,
  outcome: "success" | "failure" | "processing" = "success",
) {
  const body = await request<{
    attempt: { id: string; amountCents: number; status: string };
    duplicate: boolean;
  }>("/api/test/payments/checkout", {
    ...json(
      { resourceType, resourceId, idempotencyKey, outcome },
      auth(customerId),
    ),
  });
  if (!body.duplicate) paymentIds.push(body.attempt.id);
  return body;
}

async function beforeListen() {
  bootstrap = await request<{
    restaurants: Array<{ id: string; name: string; deliveryFee: number }>;
    menu: Array<{ id: string; restaurantId: string; name: string; price: number }>;
  }>("/api/bootstrap");
}

before(async () => {
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
  await beforeListen();
});

after(async () => {
  if (createdRideIds.length) {
    await db.delete(marketplaceRides).where(inArray(marketplaceRides.id, createdRideIds));
  }
  if (createdOrderIds.length) {
    await db.delete(marketplaceOrders).where(inArray(marketplaceOrders.id, createdOrderIds));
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
    await db.delete(marketplaceRefunds).where(inArray(marketplaceRefunds.paymentId, paymentIds));
    await db.delete(marketplacePayouts).where(inArray(marketplacePayouts.paymentId, paymentIds));
    await db
      .delete(marketplacePaymentAttempts)
      .where(inArray(marketplacePaymentAttempts.id, paymentIds));
  }
  if (createdOrderIds.length || createdRideIds.length) {
    await db
      .delete(marketplacePaymentRepairs)
      .where(
        inArray(marketplacePaymentRepairs.resourceId, [
          ...createdOrderIds,
          ...createdRideIds,
        ]),
      );
  }
  if (payoutRecipientIds.length) {
    await db
      .delete(marketplacePayoutRecipients)
      .where(inArray(marketplacePayoutRecipients.id, payoutRecipientIds));
  }
  if (reconciliationIds.length) {
    await db
      .delete(marketplacePaymentReconciliations)
      .where(inArray(marketplacePaymentReconciliations.id, reconciliationIds));
  }
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await pool.end();
});

test("uses immutable server totals with successful, failed, retry, and duplicate checkout handling", async () => {
  const customer = `${prefix}-checkout-customer`;
  const order = await createOrder(customer);
  const successful = await checkout("order", order.id, customer, `${prefix}-success`);
  assert.equal(successful.attempt.status, "paid");
  assert.equal(successful.attempt.amountCents, Math.round(order.total * 100));

  const duplicate = await checkout("order", order.id, customer, `${prefix}-success`);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.attempt.id, successful.attempt.id);

  const otherOrder = await createOrder(customer);
  const conflict = await raw("/api/test/payments/checkout", {
    ...json(
      {
        resourceType: "order",
        resourceId: otherOrder.id,
        idempotencyKey: `${prefix}-success`,
      },
      auth(customer),
    ),
  });
  assert.equal(conflict.status, 409);

  const failedOrder = await createOrder(`${prefix}-retry-customer`);
  const failed = await checkout(
    "order",
    failedOrder.id,
    `${prefix}-retry-customer`,
    `${prefix}-failed`,
    "failure",
  );
  assert.equal(failed.attempt.status, "failed");
  const retried = await checkout(
    "order",
    failedOrder.id,
    `${prefix}-retry-customer`,
    `${prefix}-retry`,
  );
  assert.equal(retried.attempt.status, "paid");
});

test("deduplicates webhooks, records disputes, and reconciles lifecycle state", async () => {
  const customer = `${prefix}-webhook-customer`;
  const order = await createOrder(customer);
  const pending = await checkout(
    "order",
    order.id,
    customer,
    `${prefix}-processing`,
    "processing",
  );
  const firstEvent = await request<{ duplicate: boolean }>("/api/test/payments/" + pending.attempt.id + "/webhook", {
    ...json(
      { eventId: `${prefix}-webhook-1`, eventType: "payment_succeeded" },
      {
        ...auth(`${prefix}-admin`, "admin"),
        "x-fake-webhook-signature": fakeWebhookSignature(
          pending.attempt.id,
          `${prefix}-webhook-1`,
          "payment_succeeded",
        ),
      },
    ),
  });
  assert.equal(firstEvent.duplicate, false);
  const duplicateEvent = await request<{ duplicate: boolean }>("/api/test/payments/" + pending.attempt.id + "/webhook", {
    ...json(
      { eventId: `${prefix}-webhook-1`, eventType: "payment_succeeded" },
      {
        ...auth(`${prefix}-admin`, "admin"),
        "x-fake-webhook-signature": fakeWebhookSignature(
          pending.attempt.id,
          `${prefix}-webhook-1`,
          "payment_succeeded",
        ),
      },
    ),
  });
  assert.equal(duplicateEvent.duplicate, true);

  const blockedOrder = await createOrder(customer);
  const processing = await checkout(
    "order",
    blockedOrder.id,
    customer,
    `${prefix}-blocked`,
    "processing",
  );
  const blocked = await raw(`/api/orders/${blockedOrder.id}/status`, {
    ...patchJson({ status: "accepted" }, auth(`${prefix}-admin`, "admin")),
  });
  assert.equal(blocked.status, 409);
  await request(`/api/test/payments/${processing.attempt.id}/webhook`, {
    ...json(
      { eventId: `${prefix}-blocked-success`, eventType: "payment_succeeded" },
      {
        ...auth(`${prefix}-admin`, "admin"),
        "x-fake-webhook-signature": fakeWebhookSignature(
          processing.attempt.id,
          `${prefix}-blocked-success`,
          "payment_succeeded",
        ),
      },
    ),
  });
  await request(`/api/orders/${blockedOrder.id}/status`, {
    ...patchJson({ status: "accepted" }, auth(`${prefix}-admin`, "admin")),
  });

  const disputedOrder = await createOrder(customer);
  const disputed = await checkout(
    "order",
    disputedOrder.id,
    customer,
    `${prefix}-disputed`,
  );
  await request(`/api/test/payments/${disputed.attempt.id}/dispute`, {
    ...json(
      { eventId: `${prefix}-dispute-1` },
      {
        ...auth(`${prefix}-admin`, "admin"),
        "x-fake-webhook-signature": fakeWebhookSignature(
          disputed.attempt.id,
          `${prefix}-dispute-1`,
          "payment_disputed",
        ),
      },
    ),
  });
  const reconciliation = await request<{ recordId: string }>(
    "/api/test/payments/reconciliation",
    {
      method: "POST",
      headers: auth(`${prefix}-admin`, "admin"),
    },
  );
  reconciliationIds.push(reconciliation.recordId);
  const reconciled = await request<{
    status: string;
    discrepancies: Array<{ resourceId?: string }>;
  }>(
    "/api/test/payments/reconciliation",
    { headers: auth(`${prefix}-admin`, "admin") },
  );
  assert.deepEqual(
    reconciled.discrepancies.filter(({ resourceId }) =>
      [order.id, blockedOrder.id, disputedOrder.id].includes(resourceId ?? ""),
    ),
    [],
  );
});

test("supports reviewed full/partial refunds but never automatically refunds paid cancellations", async () => {
  const customer = `${prefix}-refund-customer`;
  const unpaid = await createOrder(customer);
  const cancelledBeforePayment = await request<Order>(`/api/orders/${unpaid.id}/status`, {
    ...patchJson({ status: "cancelled" }, auth(customer)),
  });
  assert.equal(cancelledBeforePayment.status, "cancelled");
  assert.equal(cancelledBeforePayment.paymentStatus, "not_started");

  const paid = await createOrder(customer);
  const payment = await checkout("order", paid.id, customer, `${prefix}-cancel-paid`);
  const cancelledAfterPayment = await raw<{ error: string }>(`/api/orders/${paid.id}/status`, {
    ...patchJson({ status: "cancelled" }, auth(customer)),
  });
  assert.equal(cancelledAfterPayment.status, 409);
  assert.match(cancelledAfterPayment.body.error, /admin (refund )?review/i);
  const [unchangedPaid] = await db.select().from(marketplaceOrders).where(eq(marketplaceOrders.id, paid.id));
  assert.equal(unchangedPaid.paymentStatus, "paid");
  assert.equal((await db.select().from(marketplaceRefunds).where(eq(marketplaceRefunds.paymentId, payment.attempt.id))).length, 0);
  const reviewed = await request<{ refund: { amountCents: number } }>(
    `/api/test/payments/${payment.attempt.id}/refund`,
    json({ idempotencyKey: `${prefix}-reviewed-cancellation`, reason: "Admin-reviewed TEST cancellation" },
      auth(`${prefix}-admin`, "admin")),
  );
  assert.equal(reviewed.refund.amountCents, payment.attempt.amountCents);

  const refundOrder = await createOrder(customer);
  const refundPayment = await checkout("order", refundOrder.id, customer, `${prefix}-refunds`);
  const partial = await request<{ refund: { amountCents: number } }>(
    `/api/test/payments/${refundPayment.attempt.id}/refund`,
    {
      ...json(
        { idempotencyKey: `${prefix}-partial`, amountCents: 100, reason: "partial adjustment" },
        auth(`${prefix}-admin`, "admin"),
      ),
    },
  );
  assert.equal(partial.refund.amountCents, 100);
  const full = await request<{ refund: { amountCents: number } }>(
    `/api/test/payments/${refundPayment.attempt.id}/refund`,
    {
      ...json(
        { idempotencyKey: `${prefix}-full`, reason: "customer request" },
        auth(`${prefix}-admin`, "admin"),
      ),
    },
  );
  assert.equal(full.refund.amountCents, refundPayment.attempt.amountCents - 100);

  const overRefund = await raw(`/api/test/payments/${payment.attempt.id}/refund`, {
    ...json(
      { idempotencyKey: `${prefix}-over`, amountCents: 1, reason: "not allowed" },
      auth(`${prefix}-admin`, "admin"),
    ),
  });
  assert.equal(overRefund.status, 400);
});

test("derives ride fare on the server and preserves the configured commission", async () => {
  const customer = `${prefix}-ride-customer`;
  const ride = await createRide(customer, 6.2, 999);
  assert.equal(ride.fare, 24.5);
  const payment = await checkout("ride", ride.id, customer, `${prefix}-ride-payment`);
  assert.equal(payment.attempt.amountCents, 2450);

  const adminRides = await request<Array<Ride & { commission: number }>>("/api/rides", {
    headers: { ...auth(`${prefix}-admin`, "admin") },
  });
  const adminRide = adminRides.find((candidate) => candidate.id === ride.id);
  assert.ok(adminRide);
  const [settings] = await db
    .select()
    .from(marketplaceSettings)
    .where(eq(marketplaceSettings.id, "default"));
  assert.ok(settings);
  assert.equal(
    adminRide.commission,
    Math.round(ride.fare * (Number(settings.commission) / 100) * 100) / 100,
  );
});

test("calculates owned provider and courier payouts, prevents duplicates, and suspends failures", async () => {
  const customer = `${prefix}-payout-customer`;
  const order = await createOrder(customer);
  const adminOrders = await request<
    Array<Order & { providerEarnings: number; driverEarnings: number }>
  >("/api/orders", {
    headers: { ...auth(`${prefix}-admin`, "admin") },
  });
  const adminOrder = adminOrders.find((candidate) => candidate.id === order.id);
  assert.ok(adminOrder);
  const payment = await checkout("order", order.id, customer, `${prefix}-payout`);
  const driverId = `${prefix}-driver`;
  await db
    .update(marketplaceOrders)
    .set({ status: "completed", driver: { id: driverId, firstName: "Test Courier" } })
    .where(eq(marketplaceOrders.id, order.id));

  const providerRecipient = await request<{ id: string }>("/api/test/payment-recipients", {
    ...json(
      {
        recipientType: "provider",
        recipientId: order.providerId,
        ownerId: `${prefix}-provider-owner`,
        status: "active",
      },
      auth(`${prefix}-admin`, "admin"),
    ),
  });
  const courierRecipient = await request<{ id: string }>("/api/test/payment-recipients", {
    ...json(
      {
        recipientType: "courier",
        recipientId: driverId,
        ownerId: `${prefix}-courier-owner`,
        status: "active",
      },
      auth(`${prefix}-admin`, "admin"),
    ),
  });
  payoutRecipientIds.push(providerRecipient.id, courierRecipient.id);

  const providerPayout = await request<{ payout: { amountCents: number; recipientId: string } }>(
    `/api/test/payments/${payment.attempt.id}/payout`,
    {
      ...json(
        { idempotencyKey: `${prefix}-provider-payout`, recipientType: "provider" },
        auth(`${prefix}-admin`, "admin"),
      ),
    },
  );
  assert.equal(providerPayout.payout.recipientId, order.providerId);
  assert.equal(providerPayout.payout.amountCents, Math.round(adminOrder.providerEarnings * 100));
  const courierPayout = await request<{ payout: { amountCents: number; recipientId: string } }>(
    `/api/test/payments/${payment.attempt.id}/payout`,
    {
      ...json(
        { idempotencyKey: `${prefix}-courier-payout`, recipientType: "courier" },
        auth(`${prefix}-admin`, "admin"),
      ),
    },
  );
  assert.equal(courierPayout.payout.recipientId, driverId);
  assert.equal(
    courierPayout.payout.amountCents,
    Math.round(adminOrder.driverEarnings * 100),
  );

  const duplicate = await request<{ duplicate: boolean }>(
    `/api/test/payments/${payment.attempt.id}/payout`,
    {
      ...json(
        { idempotencyKey: `${prefix}-courier-payout`, recipientType: "courier" },
        auth(`${prefix}-admin`, "admin"),
      ),
    },
  );
  assert.equal(duplicate.duplicate, true);
  const secondKey = await raw(`/api/test/payments/${payment.attempt.id}/payout`, {
    ...json(
      { idempotencyKey: `${prefix}-courier-payout-again`, recipientType: "courier" },
      auth(`${prefix}-admin`, "admin"),
    ),
  });
  assert.equal(secondKey.status, 400);

  const suspendedOrder = await createOrder(customer);
  const suspendedPayment = await checkout(
    "order",
    suspendedOrder.id,
    customer,
    `${prefix}-suspended-payment`,
  );
  const suspendedDriver = `${prefix}-suspended-driver`;
  await db
    .update(marketplaceOrders)
    .set({ status: "completed", driver: { id: suspendedDriver } })
    .where(eq(marketplaceOrders.id, suspendedOrder.id));
  const suspendedRecipient = await request<{ id: string }>("/api/test/payment-recipients", {
    ...json(
      {
        recipientType: "courier",
        recipientId: suspendedDriver,
        ownerId: `${prefix}-suspended-owner`,
        status: "suspended",
      },
      auth(`${prefix}-admin`, "admin"),
    ),
  });
  payoutRecipientIds.push(suspendedRecipient.id);
  const suspendedPayout = await request<{ payout: { status: string; failureCode: string } }>(
    `/api/test/payments/${suspendedPayment.attempt.id}/payout`,
    {
      ...json(
        { idempotencyKey: `${prefix}-suspended-payout`, recipientType: "courier" },
        auth(`${prefix}-admin`, "admin"),
      ),
    },
  );
  assert.equal(suspendedPayout.payout.status, "failed");
  assert.equal(suspendedPayout.payout.failureCode, "recipient_suspended");
});

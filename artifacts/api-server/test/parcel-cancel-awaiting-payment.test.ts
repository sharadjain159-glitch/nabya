import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { inArray } from "drizzle-orm";
import app from "../src/app";
import { db, marketplaceOrders, pool } from "@workspace/db";

const runId = randomUUID().replaceAll("-", "");
const customerId = `parcel-cancel-${runId}-customer`;
const otherId = `parcel-cancel-${runId}-other`;
const ids = {
  parcelUnpaid: `parcel-cancel-${runId}-unpaid`,
  foodUnpaid: `parcel-cancel-${runId}-food`,
  parcelOther: `parcel-cancel-${runId}-someone-elses`,
  parcelPaid: `parcel-cancel-${runId}-paid`,
};
let server: Server;
let baseUrl = "";

function order(id: string, kind: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    kind,
    customerId,
    providerId: `provider-${runId}`,
    providerName: "Parcel cancel test",
    items: { items: [{ id: "item", name: "Item", price: 10, quantity: 1 }] },
    address: "Parcel cancel test address",
    subtotal: "10.00",
    deliveryFee: "2.00",
    total: "12.00",
    commission: "0.60",
    providerEarnings: "9.40",
    driverEarnings: "1.60",
    status: "awaiting_payment",
    paymentStatus: "pending",
    ...extra,
  };
}

async function cancel(id: string, userId = customerId) {
  const res = await fetch(`${baseUrl}/api/orders/${id}/status`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-test-user-id": userId, "x-test-role": "customer" },
    body: JSON.stringify({ status: "cancelled" }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

before(async () => {
  await db.insert(marketplaceOrders).values([
    order(ids.parcelUnpaid, "parcel"),
    order(ids.foodUnpaid, "food"),
    order(ids.parcelOther, "parcel"),
    order(ids.parcelPaid, "parcel", { status: "pending", paymentStatus: "paid", paymentId: `attempt-${runId}` }),
  ]);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.delete(marketplaceOrders).where(inArray(marketplaceOrders.id, Object.values(ids)));
  await pool.end();
});

test("a customer can cancel an unpaid parcel order in awaiting_payment", async () => {
  const result = await cancel(ids.parcelUnpaid);
  assert.equal(result.status, 200);
  assert.equal(result.body.status, "cancelled");
});

test("food already allowed this, so parcel now matches it", async () => {
  const result = await cancel(ids.foodUnpaid);
  assert.equal(result.status, 200);
  assert.equal(result.body.status, "cancelled");
});

test("another customer cannot cancel someone else's awaiting_payment parcel", async () => {
  const result = await cancel(ids.parcelOther, otherId);
  assert.equal(result.status, 404);
});

test("a paid, payment-linked parcel still needs admin refund review", async () => {
  const result = await cancel(ids.parcelPaid);
  assert.equal(result.status, 409);
});

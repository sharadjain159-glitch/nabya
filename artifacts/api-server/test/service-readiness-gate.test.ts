import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import app from "../src/app";
import { db, marketplaceServiceReadiness, pool } from "@workspace/db";
import { serviceAcceptsBookings, serviceReadinessEnforced } from "../src/lib/service-readiness-gate";

const runId = randomUUID().replaceAll("-", "");
const customer = `readiness-gate-${runId}-customer`;
const admin = `readiness-gate-${runId}-admin`;
let server: Server;
let baseUrl = "";
let saved: Array<typeof marketplaceServiceReadiness.$inferSelect> = [];
const priorFlag = process.env.NABYA_SERVICE_READINESS_ENFORCED;

before(async () => {
  saved = await db.select().from(marketplaceServiceReadiness);
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (priorFlag === undefined) delete process.env.NABYA_SERVICE_READINESS_ENFORCED;
  else process.env.NABYA_SERVICE_READINESS_ENFORCED = priorFlag;
  await db.delete(marketplaceServiceReadiness);
  if (saved.length) await db.insert(marketplaceServiceReadiness).values(saved);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

async function setReadiness(service: string, status: string) {
  const res = await fetch(`${baseUrl}/api/admin/service-readiness/${service}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-test-user-id": admin, "x-test-role": "admin" },
    body: JSON.stringify({ status }),
  });
  assert.equal(res.status, 200);
}

async function post(path: string, body: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user-id": customer },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const foodOrder = {
  kind: "food",
  providerId: `readiness-gate-${runId}-provider`,
  providerName: "Readiness gate fixture",
  items: [{ id: "i", name: "Item", price: 10, quantity: 1 }],
  address: "Sydney NSW",
  deliveryFee: 0,
};
const ride = {
  pickup: "A",
  destination: "B",
  distance: 5,
  duration: "10 min",
  fare: 20,
};

test("only ready and live services accept bookings", () => {
  assert.equal(serviceAcceptsBookings("ready"), true);
  assert.equal(serviceAcceptsBookings("live"), true);
  assert.equal(serviceAcceptsBookings("draft"), false);
  assert.equal(serviceAcceptsBookings("compliance_review"), false);
});

test("production always enforces reviewed service readiness; local rehearsal is opt-in", () => {
  assert.equal(serviceReadinessEnforced({}), false);
  assert.equal(serviceReadinessEnforced({ NODE_ENV: "production" }), true);
  assert.equal(serviceReadinessEnforced({ NODE_ENV: "production", NABYA_SERVICE_READINESS_ENFORCED: "false" }), true);
  assert.equal(serviceReadinessEnforced({ NABYA_SERVICE_READINESS_ENFORCED: "true" }), true);
  assert.equal(serviceReadinessEnforced({ NABYA_SERVICE_READINESS_ENFORCED: "1" }), false);
});

test("with enforcement on, a draft service rejects new orders and rides", async () => {
  process.env.NABYA_SERVICE_READINESS_ENFORCED = "true";
  await setReadiness("food", "draft");
  await setReadiness("rides", "compliance_review");

  const order = await post("/api/orders", foodOrder);
  assert.equal(order.status, 409);
  assert.equal(order.body.code, "service_not_ready");

  const newRide = await post("/api/rides", ride);
  assert.equal(newRide.status, 409);
  assert.equal(newRide.body.code, "service_not_ready");
});

test("a service with no stored status counts as draft", async () => {
  process.env.NABYA_SERVICE_READINESS_ENFORCED = "true";
  await db.delete(marketplaceServiceReadiness).where(eq(marketplaceServiceReadiness.service, "food"));
  const order = await post("/api/orders", foodOrder);
  assert.equal(order.status, 409);
  assert.equal(order.body.code, "service_not_ready");
});

test("a ready service passes the gate and is judged on its own merits afterwards", async () => {
  process.env.NABYA_SERVICE_READINESS_ENFORCED = "true";
  await setReadiness("food", "ready");
  await setReadiness("rides", "live");
  const order = await post("/api/orders", foodOrder);
  assert.notEqual(order.body.code, "service_not_ready");
  const newRide = await post("/api/rides", ride);
  assert.notEqual(newRide.body.code, "service_not_ready");
});

test("with enforcement off the gate does nothing, even for a draft service", async () => {
  delete process.env.NABYA_SERVICE_READINESS_ENFORCED;
  await setReadiness("food", "draft");
  const order = await post("/api/orders", foodOrder);
  assert.notEqual(order.body.code, "service_not_ready");
});

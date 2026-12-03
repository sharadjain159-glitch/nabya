import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { eq, inArray } from "drizzle-orm";
import app from "../src/app";
import {
  db,
  marketplaceCompletionConfirmations,
  marketplaceDriverProfiles,
  marketplaceOrders,
  marketplacePayouts,
  marketplaceRides,
  marketplaceSupportCases,
  pool,
} from "@workspace/db";
import { recordProviderCompletion } from "../src/lib/completion-confirmation";
import { PLATFORM_COURIER_SETTLEMENT_POLICY } from "../src/lib/marketplace-payments";
import { processOrderCourierSettlement } from "../src/lib/order-courier-settlement";
import { settleRideDriver } from "../src/lib/ride-driver-settlement";

const runId = randomUUID().replaceAll("-", "");
const customerId = `completion-routes-${runId}-customer`;
const strangerId = `completion-routes-${runId}-stranger`;
const adminId = `completion-routes-${runId}-admin`;
const orderIds: string[] = [];
const rideIds: string[] = [];
const driverIds: string[] = [];
let server: Server;
let baseUrl = "";

before(async () => {
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const ids = [...orderIds, ...rideIds];
  if (ids.length) {
    await db.delete(marketplaceSupportCases).where(eq(marketplaceSupportCases.customerId, customerId));
    await db.delete(marketplaceCompletionConfirmations).where(inArray(marketplaceCompletionConfirmations.resourceId, ids));
  }
  if (orderIds.length) {
    await db.delete(marketplacePayouts).where(inArray(marketplacePayouts.resourceId, orderIds));
    await db.delete(marketplaceOrders).where(inArray(marketplaceOrders.id, orderIds));
  }
  if (rideIds.length) await db.delete(marketplaceRides).where(inArray(marketplaceRides.id, rideIds));
  if (driverIds.length) await db.delete(marketplaceDriverProfiles).where(inArray(marketplaceDriverProfiles.driverId, driverIds));
  await pool.end();
});

async function call(method: string, path: string, userId: string, role: "customer" | "admin", body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-test-user-id": userId, "x-test-role": role },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function order(status: string, extra: Record<string, unknown> = {}) {
  const id = `completion-routes-${runId}-o${orderIds.length}`;
  orderIds.push(id);
  await db.insert(marketplaceOrders).values({
    id, kind: "food", customerId, providerId: `provider-${runId}`, providerName: "Completion routes",
    items: { items: [{ id: "i", name: "Item", price: 10, quantity: 1 }] }, address: "Addr",
    subtotal: "10.00", deliveryFee: "2.00", total: "12.00", commission: "0.60",
    providerEarnings: "9.40", driverEarnings: "1.60", status, paymentStatus: "paid",
    paymentId: `attempt-${id}`, ...extra,
  });
  return id;
}

async function ride(status: string, extra: Record<string, unknown> = {}) {
  const id = `completion-routes-${runId}-r${rideIds.length}`;
  rideIds.push(id);
  await db.insert(marketplaceRides).values({
    id, customerId, pickup: "A", destination: "B", distance: "5.00", duration: "10 min",
    fare: "20.00", commission: "2.80", driverEarnings: "17.20", status, paymentStatus: "paid",
    paymentId: `attempt-${id}`, ...extra,
  });
  return id;
}

async function completionRow(resourceId: string) {
  const [row] = await db.select().from(marketplaceCompletionConfirmations)
    .where(eq(marketplaceCompletionConfirmations.resourceId, resourceId));
  return row;
}

test("marking an order delivered opens a confirmation window in the same transaction", async () => {
  const id = await order("picked_up");
  assert.equal(await completionRow(id), undefined);
  const res = await call("PATCH", `/api/orders/${id}/status`, adminId, "admin", { status: "delivered" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const row = await completionRow(id);
  assert.equal(row?.state, "awaiting_confirmation");
  assert.equal(row?.serviceType, "food");
  assert.equal(row?.customerId, customerId);
});

test("marking a ride trip completed opens a confirmation window", async () => {
  const id = await ride("trip started");
  const res = await call("PATCH", `/api/rides/${id}/status`, adminId, "admin", { status: "trip completed" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const row = await completionRow(id);
  assert.equal(row?.state, "awaiting_confirmation");
  assert.equal(row?.serviceType, "rides");
});

test("a non-completion status change does not open a window", async () => {
  const id = await order("pending");
  await call("PATCH", `/api/orders/${id}/status`, adminId, "admin", { status: "accepted" });
  assert.equal(await completionRow(id), undefined);
});

test("customer confirms: order becomes completed; others cannot", async () => {
  const id = await order("picked_up");
  await call("PATCH", `/api/orders/${id}/status`, adminId, "admin", { status: "delivered" });
  const stranger = await call("POST", `/api/orders/${id}/confirm-completion`, strangerId, "customer");
  assert.equal(stranger.status, 404);
  const confirmed = await call("POST", `/api/orders/${id}/confirm-completion`, customerId, "customer");
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.state, "confirmed");
  const [stored] = await db.select().from(marketplaceOrders).where(eq(marketplaceOrders.id, id));
  assert.equal(stored?.status, "completed");
});

test("customer reports a problem: validated, held, support case created", async () => {
  const id = await order("picked_up");
  await call("PATCH", `/api/orders/${id}/status`, adminId, "admin", { status: "delivered" });
  const empty = await call("POST", `/api/orders/${id}/report-problem`, customerId, "customer", { reason: "  " });
  assert.equal(empty.status, 400);
  const tooLong = await call("POST", `/api/orders/${id}/report-problem`, customerId, "customer", { reason: "x".repeat(501) });
  assert.equal(tooLong.status, 400);
  const ok = await call("POST", `/api/orders/${id}/report-problem`, customerId, "customer", { reason: "Wrong items" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.state, "disputed");
  assert.ok(ok.body.supportCaseId);
  const late = await call("POST", `/api/orders/${id}/confirm-completion`, customerId, "customer");
  assert.equal(late.status, 409);
  assert.equal(late.body.code, "completion_not_confirmable");
});

test("rides confirm and report through the ride endpoints", async () => {
  const a = await ride("trip started");
  await call("PATCH", `/api/rides/${a}/status`, adminId, "admin", { status: "trip completed" });
  const confirmed = await call("POST", `/api/rides/${a}/confirm-completion`, customerId, "customer");
  assert.equal(confirmed.body.state, "confirmed");
  const b = await ride("trip started");
  await call("PATCH", `/api/rides/${b}/status`, adminId, "admin", { status: "trip completed" });
  const reported = await call("POST", `/api/rides/${b}/report-problem`, customerId, "customer", { reason: "Took the long way" });
  assert.equal(reported.body.state, "disputed");
});

test("GET /completions/mine lists only the caller's open items", async () => {
  const id = await order("picked_up");
  await call("PATCH", `/api/orders/${id}/status`, adminId, "admin", { status: "delivered" });
  const mine = await call("GET", "/api/completions/mine", customerId, "customer");
  assert.equal(mine.status, 200);
  assert.ok((mine.body.completions as Array<{ resourceId: string }>).some((c) => c.resourceId === id));
  const theirs = await call("GET", "/api/completions/mine", strangerId, "customer");
  assert.equal((theirs.body.completions as Array<{ resourceId: string }>).some((c) => c.resourceId === id), false);
  const signedOut = await fetch(`${baseUrl}/api/completions/mine`);
  assert.equal(signedOut.status, 401);
});

test("admin endpoints are admin-only and the scan/resolve/release flow works", async () => {
  const silent = await order("delivered");
  const disputedOrder = await order("delivered");
  const past = new Date(Date.now() - 48 * 3_600_000);
  await recordProviderCompletion(db, { resourceType: "order", resourceId: silent, serviceType: "food", customerId, now: past });
  await recordProviderCompletion(db, { resourceType: "order", resourceId: disputedOrder, serviceType: "food", customerId });
  await call("POST", `/api/orders/${disputedOrder}/report-problem`, customerId, "customer", { reason: "Damaged" });

  assert.equal((await call("GET", "/api/admin/completions", customerId, "customer")).status, 404);
  assert.equal((await call("POST", "/api/admin/completions/scan", customerId, "customer")).status, 404);

  const scan = await call("POST", "/api/admin/completions/scan", adminId, "admin");
  assert.equal(scan.status, 200);
  assert.ok(scan.body.escalated >= 1);

  const queue = await call("GET", "/api/admin/completions", adminId, "admin");
  const rows = queue.body.completions as Array<{ id: string; resourceId: string; state: string }>;
  const silentRow = rows.find((r) => r.resourceId === silent);
  const disputedRow = rows.find((r) => r.resourceId === disputedOrder);
  assert.equal(silentRow?.state, "needs_review");
  assert.equal(disputedRow?.state, "disputed");

  const noNote = await call("POST", `/api/admin/completions/${disputedRow!.id}/resolve`, adminId, "admin", { decision: "release" });
  assert.equal(noNote.status, 400);
  const badDecision = await call("POST", `/api/admin/completions/${disputedRow!.id}/resolve`, adminId, "admin", { decision: "nope", note: "x" });
  assert.equal(badDecision.status, 400);
  const refundTooSoon = await call("POST", `/api/admin/completions/${disputedRow!.id}/resolve`, adminId, "admin", { decision: "closed_refunded", note: "Refunded" });
  assert.equal(refundTooSoon.status, 409);
  assert.equal(refundTooSoon.body.code, "completion_refund_required");

  const batch = await call("POST", "/api/admin/completions/release", adminId, "admin", { ids: [silentRow!.id, disputedRow!.id], note: "No complaint" });
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.body.released, [silentRow!.id]);
  assert.deepEqual(batch.body.skipped, [disputedRow!.id]);

  const released = await call("POST", `/api/admin/completions/${disputedRow!.id}/resolve`, adminId, "admin", { decision: "release", note: "Reviewed, fine" });
  assert.equal(released.status, 200);
  assert.equal(released.body.completion.state, "released");
});

test("ride payout is refused while the completion is unconfirmed, and allowed to proceed once confirmed", async () => {
  const id = await ride("trip completed", { driver: { id: `driver-${runId}` } });
  await recordProviderCompletion(db, { resourceType: "ride", resourceId: id, serviceType: "rides", customerId });
  await assert.rejects(() => settleRideDriver(id, customerId), { code: "completion_not_confirmed" });
  await call("POST", `/api/rides/${id}/confirm-completion`, customerId, "customer");
  // Past the completion gate it now fails on the missing payment attempt, not on the hold.
  await assert.rejects(() => settleRideDriver(id, customerId), (error: { code?: string }) => error.code !== "completion_not_confirmed");
});

test("courier settlement holds an unconfirmed delivery and creates no payout record", async () => {
  const driverId = `completion-routes-${runId}-driver`;
  driverIds.push(driverId);
  await db.insert(marketplaceDriverProfiles).values({
    driverId, name: "Completion courier", serviceArea: "Sydney", contactEmail: `${runId}@courier.test`,
    contactPhone: "+61000000000", vehicle: "bicycle", registration: "TEST", services: ["food"],
    available: false, status: "active",
  });
  const id = await order("delivered", { driverId, deliverySettlementPolicy: PLATFORM_COURIER_SETTLEMENT_POLICY });
  await recordProviderCompletion(db, { resourceType: "order", resourceId: id, serviceType: "food", customerId });
  const result = await processOrderCourierSettlement(id);
  assert.equal(result.status, "held");
  assert.match(result.reason ?? "", /completion/i);
  const payouts = await db.select().from(marketplacePayouts).where(eq(marketplacePayouts.resourceId, id));
  assert.equal(payouts.length, 0);
});

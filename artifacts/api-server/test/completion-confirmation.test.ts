import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { eq, inArray } from "drizzle-orm";
import {
  db,
  marketplaceCompletionConfirmations,
  marketplaceOrders,
  marketplacePaymentAttempts,
  marketplaceRides,
  marketplaceSupportCases,
  pool,
} from "@workspace/db";
import {
  completionHoldsPayout,
  completionWindowHours,
  confirmCompletion,
  disputeCompletion,
  escalateOverdueCompletions,
  isCompletionStatus,
  listCompletionsForAdmin,
  recordProviderCompletion,
  releaseOverdueCompletions,
  resolveCompletion,
} from "../src/lib/completion-confirmation";

const runId = randomUUID().replaceAll("-", "");
const customerId = `completion-${runId}-customer`;
const strangerId = `completion-${runId}-stranger`;
const orderIds: string[] = [];
const rideIds: string[] = [];
const attemptIds: string[] = [];

async function order(kind = "food", status = "delivered", paymentId: string | null = null) {
  const id = `completion-${runId}-o${orderIds.length}`;
  orderIds.push(id);
  await db.insert(marketplaceOrders).values({
    id,
    kind,
    customerId,
    providerId: `provider-${runId}`,
    providerName: "Completion fixture",
    items: { items: [{ id: "i", name: "Item", price: 10, quantity: 1 }] },
    address: "Completion address",
    subtotal: "10.00",
    deliveryFee: "2.00",
    total: "12.00",
    commission: "0.60",
    providerEarnings: "9.40",
    driverEarnings: "1.60",
    status,
    paymentStatus: "paid",
    paymentId,
  });
  return id;
}

async function ride() {
  const id = `completion-${runId}-r${rideIds.length}`;
  rideIds.push(id);
  await db.insert(marketplaceRides).values({
    id, customerId, pickup: "A", destination: "B", distance: "5.00", duration: "10 min",
    fare: "20.00", commission: "2.80", driverEarnings: "17.20", status: "trip completed", paymentStatus: "paid",
  });
  return id;
}

async function state(resourceType: "order" | "ride", resourceId: string) {
  const [row] = await db.select().from(marketplaceCompletionConfirmations)
    .where(eq(marketplaceCompletionConfirmations.resourceId, resourceId));
  return row;
}

before(() => { /* rows are created per test */ });

after(async () => {
  const ids = [...orderIds, ...rideIds];
  if (ids.length) {
    await db.delete(marketplaceSupportCases).where(eq(marketplaceSupportCases.customerId, customerId));
    await db.delete(marketplaceCompletionConfirmations).where(inArray(marketplaceCompletionConfirmations.resourceId, ids));
  }
  if (orderIds.length) await db.delete(marketplaceOrders).where(inArray(marketplaceOrders.id, orderIds));
  if (rideIds.length) await db.delete(marketplaceRides).where(inArray(marketplaceRides.id, rideIds));
  if (attemptIds.length) await db.delete(marketplacePaymentAttempts).where(inArray(marketplacePaymentAttempts.id, attemptIds));
  await pool.end();
});

test("windows: 24h default, 48h laundry, 72h trades, env override bounded", () => {
  for (const s of ["food", "grocery", "pharmacy", "shopping", "parcel", "rides"]) {
    assert.equal(completionWindowHours(s, {}), 24, s);
  }
  assert.equal(completionWindowHours("laundry", {}), 48);
  assert.equal(completionWindowHours("trades", {}), 72);
  assert.equal(completionWindowHours("food", { NABYA_COMPLETION_WINDOW_HOURS_FOOD: "6" }), 6);
  assert.equal(completionWindowHours("food", { NABYA_COMPLETION_WINDOW_HOURS_FOOD: "0" }), 24);
  assert.equal(completionWindowHours("food", { NABYA_COMPLETION_WINDOW_HOURS_FOOD: "9999" }), 24);
  assert.equal(completionWindowHours("food", { NABYA_COMPLETION_WINDOW_HOURS_FOOD: "abc" }), 24);
  assert.equal(completionWindowHours("unknown-service", {}), 24);
});

test("which statuses count as the provider/driver being done", () => {
  assert.equal(isCompletionStatus("order", "delivered"), true);
  assert.equal(isCompletionStatus("order", "completed"), true);
  assert.equal(isCompletionStatus("order", "in_transit"), false);
  assert.equal(isCompletionStatus("ride", "Trip Completed"), true);
  assert.equal(isCompletionStatus("ride", "trip started"), false);
});

test("recording completion opens an awaiting row with the service window, once", async () => {
  const id = await order("laundry");
  const now = new Date("2026-11-03T00:00:00Z");
  await recordProviderCompletion(db, { resourceType: "order", resourceId: id, serviceType: "laundry", customerId, now });
  await recordProviderCompletion(db, { resourceType: "order", resourceId: id, serviceType: "laundry", customerId, now: new Date(now.getTime() + 999_999) });
  const row = await state("order", id);
  assert.equal(row?.state, "awaiting_confirmation");
  assert.equal(row?.dueAt.toISOString(), "2026-11-05T00:00:00.000Z");
  const all = await db.select().from(marketplaceCompletionConfirmations).where(eq(marketplaceCompletionConfirmations.resourceId, id));
  assert.equal(all.length, 1);
});

test("payouts are held until confirmed or released; no row means not held", async () => {
  const legacy = await order();
  assert.equal(await completionHoldsPayout("order", legacy), false, "pre-B18 job has no row");
  const id = await order();
  await recordProviderCompletion(db, { resourceType: "order", resourceId: id, serviceType: "food", customerId });
  assert.equal(await completionHoldsPayout("order", id), true, "awaiting");
  await confirmCompletion("order", id, customerId);
  assert.equal(await completionHoldsPayout("order", id), false, "confirmed");

  const d = await order();
  await recordProviderCompletion(db, { resourceType: "order", resourceId: d, serviceType: "food", customerId });
  await disputeCompletion("order", d, customerId, "Items missing");
  assert.equal(await completionHoldsPayout("order", d), true, "disputed");
});

test("only the owning customer can confirm; confirming a delivered order completes it; repeat is a no-op", async () => {
  const id = await order("food", "delivered");
  await recordProviderCompletion(db, { resourceType: "order", resourceId: id, serviceType: "food", customerId });
  assert.equal(await confirmCompletion("order", id, strangerId), null);
  assert.equal((await state("order", id))?.state, "awaiting_confirmation");

  const confirmed = await confirmCompletion("order", id, customerId);
  assert.equal(confirmed?.state, "confirmed");
  const [after1] = await db.select().from(marketplaceOrders).where(eq(marketplaceOrders.id, id));
  assert.equal(after1?.status, "completed");

  const again = await confirmCompletion("order", id, customerId);
  assert.equal(again?.state, "confirmed");
});

test("a dispute records the reason, opens a support case and cannot follow a confirmation", async () => {
  const id = await order();
  await recordProviderCompletion(db, { resourceType: "order", resourceId: id, serviceType: "food", customerId });
  assert.equal(await disputeCompletion("order", id, strangerId, "Not mine"), null);
  const disputed = await disputeCompletion("order", id, customerId, "Items missing");
  assert.equal(disputed?.state, "disputed");
  assert.equal(disputed?.disputeReason, "Items missing");
  assert.ok(disputed?.supportCaseId);
  const [supportCase] = await db.select().from(marketplaceSupportCases).where(eq(marketplaceSupportCases.id, disputed!.supportCaseId!));
  assert.equal(supportCase?.customerId, customerId);
  assert.equal(supportCase?.transactionId, id);

  const confirmedFirst = await order();
  await recordProviderCompletion(db, { resourceType: "order", resourceId: confirmedFirst, serviceType: "food", customerId });
  await confirmCompletion("order", confirmedFirst, customerId);
  await assert.rejects(() => disputeCompletion("order", confirmedFirst, customerId, "Too late"), { code: "completion_not_disputable" });
});

test("timeout escalates only overdue awaiting rows to admin review, never auto-pays", async () => {
  const overdue = await order();
  const fresh = await order();
  const disputed = await order();
  const t0 = new Date("2026-11-03T00:00:00Z");
  for (const id of [overdue, fresh, disputed]) {
    await recordProviderCompletion(db, { resourceType: "order", resourceId: id, serviceType: "food", customerId, now: id === fresh ? new Date(t0.getTime() + 23 * 3_600_000) : t0 });
  }
  await disputeCompletion("order", disputed, customerId, "Wrong order", new Date(t0.getTime() + 1000));

  const count = await escalateOverdueCompletions(new Date(t0.getTime() + 25 * 3_600_000));
  assert.ok(count >= 1);
  assert.equal((await state("order", overdue))?.state, "needs_review");
  assert.ok((await state("order", overdue))?.escalatedAt);
  assert.equal((await state("order", fresh))?.state, "awaiting_confirmation");
  assert.equal((await state("order", disputed))?.state, "disputed");
  assert.equal(await completionHoldsPayout("order", overdue), true, "escalation keeps the hold");
});

test("a customer can still confirm or dispute after escalation", async () => {
  const id = await order();
  const t0 = new Date("2026-11-03T00:00:00Z");
  await recordProviderCompletion(db, { resourceType: "order", resourceId: id, serviceType: "food", customerId, now: t0 });
  await escalateOverdueCompletions(new Date(t0.getTime() + 30 * 3_600_000));
  assert.equal((await confirmCompletion("order", id, customerId))?.state, "confirmed");
});

test("admin resolves: release allows payout; refund close requires a refunded payment", async () => {
  const toRelease = await order();
  await recordProviderCompletion(db, { resourceType: "order", resourceId: toRelease, serviceType: "food", customerId });
  await disputeCompletion("order", toRelease, customerId, "Late");
  const row = await state("order", toRelease);
  const released = await resolveCompletion(row!.id, "admin-1", "release", "Checked with the driver");
  assert.equal(released.state, "released");
  assert.equal(released.resolvedBy, "admin-1");
  assert.equal(await completionHoldsPayout("order", toRelease), false);

  const attemptId = `completion-${runId}-attempt`;
  attemptIds.push(attemptId);
  const refundedOrder = await order("food", "delivered", attemptId);
  await db.insert(marketplacePaymentAttempts).values({
    id: attemptId, resourceType: "order", resourceId: refundedOrder, customerId, amountCents: 1200,
    currency: "aud", idempotencyKey: `stripe:${attemptId}`, stripeMode: "test", status: "paid",
  });
  await recordProviderCompletion(db, { resourceType: "order", resourceId: refundedOrder, serviceType: "food", customerId });
  await disputeCompletion("order", refundedOrder, customerId, "Never arrived");
  const refundRow = await state("order", refundedOrder);
  await assert.rejects(() => resolveCompletion(refundRow!.id, "admin-1", "closed_refunded", "Refunded"), { code: "completion_refund_required" });
  await db.update(marketplacePaymentAttempts).set({ status: "refunded" }).where(eq(marketplacePaymentAttempts.id, attemptId));
  const closed = await resolveCompletion(refundRow!.id, "admin-1", "closed_refunded", "Refunded in full");
  assert.equal(closed.state, "closed_refunded");
  assert.equal(await completionHoldsPayout("order", refundedOrder), true, "a refunded job is never paid out");
});

test("batch release moves only needs_review rows; disputed rows are untouched", async () => {
  const silent = await order();
  const disputed = await order();
  const t0 = new Date("2026-11-03T00:00:00Z");
  for (const id of [silent, disputed]) {
    await recordProviderCompletion(db, { resourceType: "order", resourceId: id, serviceType: "food", customerId, now: t0 });
  }
  await disputeCompletion("order", disputed, customerId, "Wrong", new Date(t0.getTime() + 1000));
  await escalateOverdueCompletions(new Date(t0.getTime() + 25 * 3_600_000));
  const ids = [(await state("order", silent))!.id, (await state("order", disputed))!.id];
  const result = await releaseOverdueCompletions(ids, "admin-1", "Batch: no complaint received");
  assert.deepEqual(result.released, [ids[0]]);
  assert.deepEqual(result.skipped, [ids[1]]);
  assert.equal((await state("order", silent))?.state, "released");
  assert.equal((await state("order", disputed))?.state, "disputed");
});

test("admin queue lists disputed and needs_review rows only", async () => {
  const queued = await order();
  const quiet = await order();
  await recordProviderCompletion(db, { resourceType: "order", resourceId: queued, serviceType: "food", customerId });
  await disputeCompletion("order", queued, customerId, "Broken");
  await recordProviderCompletion(db, { resourceType: "order", resourceId: quiet, serviceType: "food", customerId });
  const queue = await listCompletionsForAdmin();
  assert.ok(queue.some((row) => row.resourceId === queued));
  assert.ok(!queue.some((row) => row.resourceId === quiet));
});

test("rides use the same flow", async () => {
  const id = await ride();
  await recordProviderCompletion(db, { resourceType: "ride", resourceId: id, serviceType: "rides", customerId });
  assert.equal(await completionHoldsPayout("ride", id), true);
  assert.equal((await confirmCompletion("ride", id, customerId))?.state, "confirmed");
  assert.equal(await completionHoldsPayout("ride", id), false);
});

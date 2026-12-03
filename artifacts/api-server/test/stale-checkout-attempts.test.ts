import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import app from "../src/app";
import { db, marketplacePaymentAttempts, pool } from "@workspace/db";
import {
  isProvablyUnpayableAttempt,
  NEVER_CREATED_FAILURE_CODE,
  sweepStaleCheckoutAttempts,
  UNCONFIRMED_ATTEMPT_SAFE_AGE_MS,
} from "../src/lib/stale-checkout-attempts";

const run = `b3-${randomUUID().slice(0, 8)}`;
const HOUR = 60 * 60 * 1000;
let server: Server;
let baseUrl: string;

before(async () => {
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await db.delete(marketplacePaymentAttempts).where(like(marketplacePaymentAttempts.id, `${run}%`));
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
});

const attempt = (
  suffix: string,
  ageHours: number,
  extra: Partial<typeof marketplacePaymentAttempts.$inferInsert> = {},
) => ({
  id: `${run}-${suffix}`,
  resourceType: "order",
  resourceId: `${run}-order-${suffix}`,
  customerId: `${run}-customer`,
  amountCents: 1000,
  currency: "aud",
  idempotencyKey: `stripe:${run}-${suffix}`,
  stripeMode: "test",
  status: "processing",
  createdAt: new Date(Date.now() - ageHours * HOUR),
  ...extra,
});

const stored = async (suffix: string) =>
  (await db.select().from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, `${run}-${suffix}`)))[0]!;

test("only processing attempts with no Session or PaymentIntent older than the Session lifetime are swept", async () => {
  await db.insert(marketplacePaymentAttempts).values([
    attempt("stuck", 26),
    attempt("young", 24),
    attempt("has-session", 26, { stripeCheckoutSessionId: `cs_test_${run}` }),
    attempt("has-intent", 26, { stripePaymentIntentId: `pi_${run}` }),
    attempt("paid", 26, { status: "paid" }),
  ]);
  const result = await sweepStaleCheckoutAttempts();
  assert.ok(result.swept.includes(`${run}-stuck`));
  for (const other of ["young", "has-session", "has-intent", "paid"]) {
    assert.equal(result.swept.includes(`${run}-${other}`), false, other);
  }
  const stuck = await stored("stuck");
  assert.equal(stuck.status, "failed");
  assert.equal(stuck.failureCode, NEVER_CREATED_FAILURE_CODE);
  assert.equal((await stored("young")).status, "processing");
  assert.equal((await stored("has-session")).status, "processing");
  assert.equal((await stored("has-intent")).status, "processing");
  assert.equal((await stored("paid")).status, "paid");
  // Idempotent: a second sweep does not touch the same attempt again.
  assert.equal((await sweepStaleCheckoutAttempts()).swept.includes(`${run}-stuck`), false);
});

test("provably unpayable attempts are recognised only past the 25h Session-lifetime margin", () => {
  const base = {
    status: "processing", failureCode: null, createdAt: new Date(0),
    stripeCheckoutSessionId: null, stripePaymentIntentId: null,
  };
  const at = (ms: number) => UNCONFIRMED_ATTEMPT_SAFE_AGE_MS + ms;
  assert.equal(isProvablyUnpayableAttempt(base, at(1)), true);
  assert.equal(isProvablyUnpayableAttempt(base, at(-1)), false);
  assert.equal(isProvablyUnpayableAttempt({ ...base, stripeCheckoutSessionId: "cs_x" }, at(1)), false);
  assert.equal(isProvablyUnpayableAttempt({ ...base, stripePaymentIntentId: "pi_x" }, at(1)), false);
  // Only our own marker proves a failed attempt safe; other failures stay unconfirmed.
  assert.equal(isProvablyUnpayableAttempt({ ...base, status: "failed", failureCode: NEVER_CREATED_FAILURE_CODE }, at(1)), true);
  assert.equal(isProvablyUnpayableAttempt({ ...base, status: "failed", failureCode: "stripe_request_failed" }, at(1)), false);
  assert.equal(isProvablyUnpayableAttempt({ ...base, status: "paid" }, at(1)), false);
});

test("admin sweep route is admin-only and reports swept attempts", async () => {
  await db.insert(marketplacePaymentAttempts).values(attempt("route", 30));
  const call = (headers: Record<string, string>) =>
    fetch(`${baseUrl}/api/admin/payments/sweep-stale-attempts`, { method: "POST", headers });
  assert.equal((await call({})).status, 401);
  const customer = await call({ "x-test-user-id": `${run}-customer`, "x-test-role": "customer" });
  assert.ok([403, 404].includes(customer.status), String(customer.status));
  assert.equal((await stored("route")).status, "processing");
  const admin = await call({ "x-test-user-id": `${run}-admin`, "x-test-role": "admin" });
  assert.equal(admin.status, 200);
  const body = (await admin.json()) as { swept: string[] };
  assert.ok(body.swept.includes(`${run}-route`));
  assert.equal((await stored("route")).failureCode, NEVER_CREATED_FAILURE_CODE);
});

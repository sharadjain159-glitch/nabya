import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { like, sql } from "drizzle-orm";
import { db, marketplacePaymentAttempts, marketplaceSettings, pool } from "@workspace/db";
import { buildLivePreflight, loadPreflightFacts, SECRET_NAMES } from "../src/lib/live-preflight";
import { getActiveStripeMode } from "../src/lib/stripe-connect";

// B1: the preflight is read-only, reports secrets by NAME only, and the LIVE
// flag never reclassifies stored TEST rows.
const run = `b1-${randomUUID().slice(0, 8)}`;

after(async () => {
  await db.delete(marketplacePaymentAttempts).where(like(marketplacePaymentAttempts.id, `${run}%`));
  await pool.end();
});

const baseFacts = {
  activeMode: "test" as const,
  liveFlagSet: false,
  secretsPresent: Object.fromEntries(SECRET_NAMES.map((name) => [name, false])) as Record<string, boolean>,
  replitDomains: ["nabya.com.au"],
  corsOriginsSet: true,
  commissionPercent: 14 as number | null,
  attemptsByMode: { test: 5, live: 0, unclassified: 2 },
  recoveryWorkerOptedIn: false,
};

test("a TEST-only setup reports TEST mode, missing LIVE secrets and not ready for LIVE", () => {
  const report = buildLivePreflight(baseFacts);
  assert.equal(report.activeMode, "test");
  assert.equal(report.readyForLive, false);
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId["live-secret-STRIPE_LIVE_SECRET_KEY"]!.status, "missing");
  assert.equal(byId["live-secret-STRIPE_LIVE_WEBHOOK_SECRET"]!.status, "missing");
  assert.equal(byId["commission"]!.status, "ok");
  assert.equal(byId["history-unclassified"]!.status, "warn", "legacy NULL-mode rows are surfaced, left alone");
  assert.ok(report.blockers.length > 0);
});

test("commission other than 14 is a failure with the observed value", () => {
  for (const value of [6, 14.5, null]) {
    const report = buildLivePreflight({ ...baseFacts, commissionPercent: value });
    const check = report.checks.find((c) => c.id === "commission")!;
    assert.equal(check.status, "fail");
    assert.equal(report.readyForLive, false);
  }
});

test("present secrets and a LIVE flag cannot certify a blocked checkout mode", () => {
  const report = buildLivePreflight({
    ...baseFacts,
    secretsPresent: Object.fromEntries(SECRET_NAMES.map((name) => [name, true])),
    liveFlagSet: true,
  });
  assert.equal(report.readyForLive, false);
  assert.ok(report.blockers.includes("active-mode"));
});

test("receipt-only diagnostics need their secret only when explicitly enabled", () => {
  const facts = {
    ...baseFacts, activeMode: "live" as const, liveFlagSet: true,
    secretsPresent: { ...Object.fromEntries(SECRET_NAMES.map(name => [name, true])), STRIPE_LIVE_RECEIPT_WEBHOOK_SECRET: false },
  };
  assert.equal(buildLivePreflight(facts).readyForLive, true);
  const enabled = buildLivePreflight({ ...facts, receiptWebhookEnabled: true });
  assert.equal(enabled.readyForLive, false);
  assert.ok(enabled.blockers.includes("live-secret-STRIPE_LIVE_RECEIPT_WEBHOOK_SECRET"));
});

test("paused checkout cannot report ready for new LIVE payments", () => {
  const facts = { ...baseFacts, activeMode: "live" as const, liveFlagSet: true,
    secretsPresent: Object.fromEntries(SECRET_NAMES.map(name => [name, true])),
    newPaymentsPaused: true };
  const report = buildLivePreflight(facts);
  assert.equal(report.readyForLive, false);
  assert.ok(report.blockers.includes("new-payments-paused"));
});

test("configured active LIVE mode passes environment checks without exposing secret values", () => {
  const sentinel = `sk_live_SENTINEL_${run}`;
  const previous = process.env.STRIPE_LIVE_SECRET_KEY;
  process.env.STRIPE_LIVE_SECRET_KEY = sentinel;
  try {
    const facts = {
      ...baseFacts,
      activeMode: "live" as const,
      secretsPresent: Object.fromEntries(SECRET_NAMES.map((name) => [name, true])) as Record<string, boolean>,
      liveFlagSet: true,
    };
    const report = buildLivePreflight(facts);
    assert.equal(report.readyForLive, true, JSON.stringify(report.blockers));
    assert.doesNotMatch(JSON.stringify(report), new RegExp(sentinel));
  } finally {
    if (previous === undefined) delete process.env.STRIPE_LIVE_SECRET_KEY;
    else process.env.STRIPE_LIVE_SECRET_KEY = previous;
  }
});

test("loadPreflightFacts reads presence booleans only", async () => {
  const sentinel = `whsec_SENTINEL_${run}`;
  const previous = process.env.STRIPE_LIVE_WEBHOOK_SECRET;
  process.env.STRIPE_LIVE_WEBHOOK_SECRET = sentinel;
  try {
    const facts = await loadPreflightFacts();
    assert.equal(facts.secretsPresent["STRIPE_LIVE_WEBHOOK_SECRET"], true);
    assert.doesNotMatch(JSON.stringify(facts), new RegExp(sentinel));
    for (const value of Object.values(facts.secretsPresent)) assert.equal(typeof value, "boolean");
  } finally {
    if (previous === undefined) delete process.env.STRIPE_LIVE_WEBHOOK_SECRET;
    else process.env.STRIPE_LIVE_WEBHOOK_SECRET = previous;
  }
});

test("running the preflight and flipping the LIVE flag does not reclassify or modify stored rows", async () => {
  await db.insert(marketplacePaymentAttempts).values([
    { id: `${run}-t`, resourceType: "order", resourceId: `${run}-o1`, customerId: "c", amountCents: 100, currency: "aud", idempotencyKey: `k-${run}-t`, stripeMode: "test", status: "paid" },
    { id: `${run}-n`, resourceType: "order", resourceId: `${run}-o2`, customerId: "c", amountCents: 100, currency: "aud", idempotencyKey: `k-${run}-n`, status: "paid" },
  ]);
  const snapshot = async () => {
    const rows = await db.select().from(marketplacePaymentAttempts).where(like(marketplacePaymentAttempts.id, `${run}%`));
    const settings = await db.select().from(marketplaceSettings);
    return JSON.stringify({ rows: rows.sort((a, b) => a.id.localeCompare(b.id)), settings });
  };
  const before = await snapshot();
  const prior = process.env.NABYA_LIVE_PAYMENTS_ENABLED;
  try {
    await loadPreflightFacts();
    process.env.NABYA_LIVE_PAYMENTS_ENABLED = "true";
    // Outside production the flag is refused rather than honoured; either way nothing is written.
    assert.throws(() => getActiveStripeMode(), /Live payments can only be enabled in production/);
    const facts = await loadPreflightFacts();
    assert.equal(facts.liveFlagSet, true);
    assert.equal(facts.activeMode, "unavailable", "an unusable LIVE flag blocks checkout rather than falling back to TEST");
    assert.ok(buildLivePreflight(facts).blockers.length > 0);
    delete process.env.NABYA_LIVE_PAYMENTS_ENABLED;
    await loadPreflightFacts();
  } finally {
    if (prior === undefined) delete process.env.NABYA_LIVE_PAYMENTS_ENABLED;
    else process.env.NABYA_LIVE_PAYMENTS_ENABLED = prior;
  }
  assert.equal(await snapshot(), before);
  const counts = await db.execute(sql`select coalesce(stripe_mode, 'NULL') as m, count(*)::int as n from marketplace_payment_attempts where id like ${`${run}%`} group by 1 order by 1`);
  assert.deepEqual(counts.rows, [{ m: "NULL", n: 1 }, { m: "test", n: 1 }]);
});

test("the preflight CLI and runbook exist, and the CLI issues no writes", async () => {
  const { readFileSync } = await import("node:fs");
  const cli = readFileSync(new URL("../src/cli/live-preflight.ts", import.meta.url), "utf8");
  const lib = readFileSync(new URL("../src/lib/live-preflight.ts", import.meta.url), "utf8");
  for (const source of [cli, lib]) {
    assert.doesNotMatch(source, /\.(insert|update|delete)\(|\bexecute\(sql`\s*(insert|update|delete|alter|drop|truncate)/i);
  }
  const runbook = readFileSync(new URL("../../../docs/live-cutover-runbook.md", import.meta.url), "utf8");
  assert.match(runbook, /Rollback/);
  assert.match(runbook, /NABYA_LIVE_PAYMENTS_ENABLED/);
  assert.match(runbook, /LIVE_FINANCIAL_PATHS_VALIDATED/);
});

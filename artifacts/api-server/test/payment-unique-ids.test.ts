import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import {
  db,
  marketplaceBankPayoutEvidence,
  marketplacePaymentDisputes,
  marketplacePayouts,
  marketplaceRefunds,
  pool,
} from "@workspace/db";

// B4: Stripe object IDs and the transfer attempt key must be unique in the DB,
// not only by application convention.
const run = `b4-${randomUUID().slice(0, 8)}`;

function isUniqueViolation(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code === "23505" || e?.cause?.code === "23505";
}

const payout = (suffix: string, extra: Partial<typeof marketplacePayouts.$inferInsert> = {}) => ({
  id: `${run}-payout-${suffix}`,
  paymentId: `${run}-pay`,
  resourceType: "order",
  resourceId: `${run}-order`,
  recipientType: "courier",
  recipientId: `${run}-courier-${suffix}`,
  amountCents: 100,
  idempotencyKey: `${run}-idem-${suffix}`,
  status: "pending",
  ...extra,
});

const refund = (suffix: string, extra: Partial<typeof marketplaceRefunds.$inferInsert> = {}) => ({
  id: `${run}-refund-${suffix}`,
  paymentId: `${run}-pay`,
  resourceType: "order",
  resourceId: `${run}-order`,
  amountCents: 100,
  reason: "test",
  idempotencyKey: `${run}-refund-idem-${suffix}`,
  status: "succeeded",
  ...extra,
});

const dispute = (suffix: string, extra: Partial<typeof marketplacePaymentDisputes.$inferInsert> = {}) => ({
  id: `${run}-dispute-${suffix}`,
  paymentId: `${run}-pay`,
  resourceType: "order",
  resourceId: `${run}-order`,
  status: "open",
  reason: "test",
  amountCents: 100,
  ...extra,
});

after(async () => {
  await db.delete(marketplacePayouts).where(like(marketplacePayouts.id, `${run}%`));
  await db.delete(marketplaceRefunds).where(like(marketplaceRefunds.id, `${run}%`));
  await db.delete(marketplacePaymentDisputes).where(like(marketplacePaymentDisputes.id, `${run}%`));
  await db.delete(marketplaceBankPayoutEvidence).where(like(marketplaceBankPayoutEvidence.id, `${run}%`));
  await pool.end();
});

test("a Stripe transfer ID can be stored on only one payout; NULLs stay allowed", async () => {
  await db.insert(marketplacePayouts).values(payout("t1", { stripeTransferId: `tr_${run}` }));
  await assert.rejects(
    db.insert(marketplacePayouts).values(payout("t2", { stripeTransferId: `tr_${run}` })),
    isUniqueViolation,
  );
  await db.insert(marketplacePayouts).values([payout("n1"), payout("n2")]);
});

test("a transfer attempt key can be stored on only one payout; NULLs stay allowed", async () => {
  await db.insert(marketplacePayouts).values(payout("k1", { stripeTransferAttemptKey: `key-${run}` }));
  await assert.rejects(
    db.insert(marketplacePayouts).values(payout("k2", { stripeTransferAttemptKey: `key-${run}` })),
    isUniqueViolation,
  );
});

test("a Stripe refund ID can be stored on only one refund row", async () => {
  await db.insert(marketplaceRefunds).values(refund("r1", { stripeRefundId: `re_${run}` }));
  await assert.rejects(
    db.insert(marketplaceRefunds).values(refund("r2", { stripeRefundId: `re_${run}` })),
    isUniqueViolation,
  );
  await db.insert(marketplaceRefunds).values([refund("rn1"), refund("rn2")]);
});

test("a Stripe dispute ID can be stored on only one dispute row", async () => {
  await db.insert(marketplacePaymentDisputes).values(dispute("d1", { stripeDisputeId: `dp_${run}` }));
  await assert.rejects(
    db.insert(marketplacePaymentDisputes).values(dispute("d2", { stripeDisputeId: `dp_${run}` })),
    isUniqueViolation,
  );
  await db.insert(marketplacePaymentDisputes).values([dispute("dn1"), dispute("dn2")]);
});

test("a bank payout is unique per mode, account and payout ID even under a different row id", async () => {
  const row = (suffix: string) => ({
    id: `${run}-bank-${suffix}`,
    stripeMode: "test",
    stripeAccountId: `acct_${run}`,
    stripePayoutId: `po_${run}`,
    ownerUserId: `${run}-owner`,
    recipientType: "courier",
    status: "paid",
    amountCents: 100,
    currency: "aud",
    lastEventId: `evt_${run}`,
  });
  await db.insert(marketplaceBankPayoutEvidence).values(row("a"));
  await assert.rejects(db.insert(marketplaceBankPayoutEvidence).values(row("b")), isUniqueViolation);
  const [{ n }] = (await db.select().from(marketplaceBankPayoutEvidence)
    .where(eq(marketplaceBankPayoutEvidence.stripePayoutId, `po_${run}`))).map((r) => ({ n: r.id }));
  assert.equal(n, `${run}-bank-a`);
});

test("review SQL is additive, guarded by a duplicate pre-check, and listed as pending", () => {
  const root = new URL("../../../docs/migrations/", import.meta.url);
  const sql = readFileSync(new URL("b4-unique-payment-ids-review-only.sql", root), "utf8");
  const executable = sql.replace(/--[^\n]*/g, "");
  assert.doesNotMatch(executable, /\b(?:DROP|TRUNCATE|DELETE|UPDATE|ALTER\s+COLUMN)\b/i);
  assert.match(sql, /REVIEW ONLY/);
  assert.match(executable, /RAISE EXCEPTION/);
  for (const name of [
    "marketplace_payouts_transfer_id_uidx",
    "marketplace_payouts_transfer_attempt_key_uidx",
    "marketplace_refunds_stripe_refund_id_uidx",
    "marketplace_payment_disputes_stripe_dispute_id_uidx",
    "marketplace_bank_payout_evidence_payout_uidx",
  ]) {
    assert.match(executable, new RegExp(`CREATE UNIQUE INDEX IF NOT EXISTS "?${name}"?`), name);
  }
  const pending = readFileSync(new URL("MIGRATIONS_PENDING.md", root), "utf8");
  assert.match(pending, /b4-unique-payment-ids-review-only\.sql/);
});

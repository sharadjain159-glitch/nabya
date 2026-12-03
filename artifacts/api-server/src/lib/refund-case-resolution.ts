import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  db, withFinancialOrderLock, marketplacePaymentAttempts as attempts,
  marketplaceOrders as orders, marketplaceRides as rides,
  marketplaceRefunds as refunds, marketplacePayouts as payouts,
  marketplacePaymentDisputes as disputes, marketplaceSupportCases as cases,
  marketplaceSupportCaseEvents as events, marketplaceSupportCaseNotes as notes,
  marketplaceFraudSignals as signals,
} from "@workspace/db";

/** Called only after fresh Stripe refund and transfer reconciliation succeeds.
 * No external calls or financial mutations. Historical/general cases stay manual.
 */
export async function closeReconciledRefundCases(paymentId: string) {
  const [observed] = await db.select().from(attempts).where(eq(attempts.id, paymentId));
  if (!observed) return 0;
  return withFinancialOrderLock(observed.resourceId, () => db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`payment:${paymentId}`}))`);
    const [payment] = await tx.select().from(attempts).where(eq(attempts.id, paymentId)).for("update");
    if (!payment || payment.status !== "refunded" || payment.captureStatus !== "succeeded" ||
        !payment.stripePaymentIntentId || !["test", "live"].includes(payment.stripeMode ?? "") ||
        payment.currency !== "aud" || !Number.isSafeInteger(payment.amountCents) || payment.amountCents <= 0 ||
        !["order", "ride"].includes(payment.resourceType)) return 0;
    const resources = payment.resourceType === "order" ? orders : rides;
    const [resource] = await tx.select().from(resources).where(and(
      eq(resources.id, payment.resourceId), eq(resources.paymentId, paymentId),
      eq(resources.customerId, payment.customerId), eq(resources.paymentStatus, "refunded"),
    )).for("update");
    if (!resource) return 0;
    const recordedRefunds = await tx.select().from(refunds).where(eq(refunds.paymentId, paymentId));
    if (recordedRefunds.some(row => !["succeeded", "failed"].includes(row.status)) ||
        recordedRefunds.filter(row => row.status === "succeeded").some(row => !row.stripeRefundId || row.amountCents <= 0) ||
        recordedRefunds.filter(row => row.status === "succeeded").reduce((sum, row) => sum + row.amountCents, 0) !== payment.amountCents) return 0;
    const [dispute] = await tx.select({ id: disputes.id }).from(disputes).where(eq(disputes.paymentId, paymentId)).limit(1);
    const settlements = await tx.select().from(payouts).where(eq(payouts.paymentId, paymentId));
    if (dispute || settlements.some(row => row.status !== "reversed" || row.settlementStatus !== "reversed" || !row.reconciledAt)) return 0;
    const linked = await tx.select().from(cases).where(and(
      eq(cases.refundPaymentId, paymentId), eq(cases.transactionType, payment.resourceType),
      eq(cases.transactionId, payment.resourceId), eq(cases.customerId, payment.customerId),
      eq(cases.category, "refund_cancellation_dispute"), eq(cases.severity, "routine"),
      inArray(cases.status, ["open", "waiting_for_customer", "waiting_for_provider"]),
    )).for("update");
    let closed = 0;
    for (const supportCase of linked) {
      // Subsequent staff/provider notes or risk reports can introduce other issues.
      const [note] = await tx.select({ id: notes.id }).from(notes).where(eq(notes.caseId, supportCase.id)).limit(1);
      const [signal] = await tx.select({ id: signals.id }).from(signals).where(eq(signals.relatedCaseId, supportCase.id)).limit(1);
      if (note || signal) continue;
      const now = new Date();
      await tx.update(cases).set({ status: "closed", resolvedAt: now, closedAt: now, updatedAt: now })
        .where(eq(cases.id, supportCase.id));
      await tx.insert(events).values({
        id: `CASE-EVT-${randomUUID()}`, caseId: supportCase.id, actorId: "system:refund-reconciliation",
        actorRole: "system", fromStatus: supportCase.status, toStatus: "closed",
        customerVisibleNote: "Full refund and payment reconciliation verified. This refund-only case is closed.",
      });
      closed++;
    }
    return closed;
  }));
}

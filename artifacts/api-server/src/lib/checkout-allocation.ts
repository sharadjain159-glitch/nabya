import { eq } from "drizzle-orm";
import { and } from "drizzle-orm";
import { db, marketplaceCheckoutAllocations, marketplacePaymentAttempts, marketplacePaymentEvents } from "@workspace/db";
import { calculateStripeCheckoutAmounts, PARCEL_COMPLETION_SETTLEMENT_POLICY, type PaymentResource } from "./marketplace-payments";
import { digest } from "./provider-fee-agreements";

export const FINANCIAL_ALLOCATION_POLICY = "checkout.policy.financial_allocation.v1";
type Input = { paymentId: string; mode: "test" | "live"; resource: PaymentResource;
  destination: string | null; courierDestination: string | null };
const accountId = (value: string | null) => typeof value === "string" && /^acct_[A-Za-z0-9_]+$/.test(value);

/** Frozen AUD allocation, independent of tax document preparation. This does
 * not certify GST registration, issue an invoice or add GST to the quote. */
export function buildCheckoutAllocation(input: Input) {
  const { resource: r } = input;
  if (!r.pricingSnapshot?.version || r.lifecycleStatus !== "awaiting_payment" ||
      !["processing", "not_started", "failed"].includes(r.paymentStatus)) throw new Error("A versioned unpaid quote is required");
  const amounts = calculateStripeCheckoutAmounts(r);
  const parcel = r.type === "order" && r.serviceKind === "parcel" && r.deliverySettlementPolicy === PARCEL_COMPLETION_SETTLEMENT_POLICY;
  const platformCharge = r.type === "ride" || parcel;
  if (r.type === "order" && r.serviceKind === "parcel" && !parcel) throw new Error("A completion-held Parcel quote is required");
  const providerCents = platformCharge ? 0 : r.providerEarningsCents;
  const courierCents = r.driverEarningsCents;
  const platformRetainedCents = r.commissionCents + (r.type === "ride" ? 0 : r.courierCommissionCents ?? 0) + amounts.customerPaymentFeeCents;
  if (![providerCents, courierCents, platformRetainedCents].every(v => Number.isSafeInteger(v) && v! >= 0) ||
      providerCents! + courierCents + platformRetainedCents !== amounts.customerTotalCents ||
      (platformCharge ? input.destination !== null : !accountId(input.destination) || providerCents !== amounts.providerAmountCents) ||
      ((platformCharge || courierCents > 0) && (!r.assignedDriverId || !accountId(input.courierDestination))) ||
      (!platformCharge && courierCents === 0 && input.courierDestination !== null)) {
    throw new Error("Checkout recipient allocation does not balance with the quote");
  }
  return {
    version: "financial_allocation_v1", paymentId: input.paymentId, mode: input.mode, currency: "aud",
    resourceType: r.type, resourceId: r.id, customerId: r.customerId, service: r.serviceKind ?? "rides",
    pricingSnapshot: r.pricingSnapshot, settlementPolicy: r.deliverySettlementPolicy ?? null,
    captureDestination: input.destination, amounts,
    provider: { id: platformCharge ? null : r.providerId ?? null, destination: input.destination, amountCents: providerCents! },
    courier: { id: platformCharge || courierCents > 0 ? r.assignedDriverId! : null,
      destination: input.courierDestination, amountCents: courierCents },
    platformRetainedCents, taxDocumentIssued: false,
  };
}

export async function freezeCheckoutAllocation(input: Input) {
  const snapshot = buildCheckoutAllocation(input), snapshotHash = digest(snapshot);
  return db.transaction(async tx => {
    const [attempt] = await tx.select().from(marketplacePaymentAttempts).where(eq(marketplacePaymentAttempts.id, input.paymentId)).for("update");
    if (!attempt || attempt.stripeMode !== input.mode || attempt.resourceId !== input.resource.id ||
        attempt.resourceType !== input.resource.type || attempt.customerId !== input.resource.customerId ||
        attempt.amountCents !== snapshot.amounts.customerTotalCents || attempt.currency !== "aud" ||
        !["processing", "failed"].includes(attempt.status)) throw new Error("Payment does not match its frozen allocation");
    const [prior] = await tx.select().from(marketplaceCheckoutAllocations).where(eq(marketplaceCheckoutAllocations.paymentId, input.paymentId));
    if (!prior && (attempt.stripeCheckoutSessionId || attempt.stripePaymentIntentId)) throw new Error("The original allocation is missing; do not reconstruct an existing Stripe payment");
    await tx.insert(marketplaceCheckoutAllocations).values({ paymentId: input.paymentId,
      stripeMode: input.mode, snapshot, snapshotHash }).onConflictDoNothing({ target: marketplaceCheckoutAllocations.paymentId });
    const [stored] = await tx.select().from(marketplaceCheckoutAllocations).where(eq(marketplaceCheckoutAllocations.paymentId, input.paymentId));
    if (!stored || stored.stripeMode !== input.mode || stored.snapshotHash !== snapshotHash || digest(stored.snapshot) !== snapshotHash)
      throw new Error("Checkout allocation changed; the original payment requires review");
    return snapshot;
  });
}

/** New-policy transfers must retain the recipient and entitlement frozen before
 * capture. Legacy payments continue through their existing reviewed policy. */
export async function assertFrozenCheckoutRecipient(paymentId: string, role: "provider" | "courier",
  recipientId: string, destination: string, amountCents: number) {
  const [policy] = await db.select({ id: marketplacePaymentEvents.id }).from(marketplacePaymentEvents).where(and(
    eq(marketplacePaymentEvents.paymentId, paymentId), eq(marketplacePaymentEvents.eventType, FINANCIAL_ALLOCATION_POLICY)));
  if (!policy) return;
  const [row] = await db.select().from(marketplaceCheckoutAllocations).where(eq(marketplaceCheckoutAllocations.paymentId, paymentId));
  const recipient = row?.snapshot[role] as { id?: string; destination?: string; amountCents?: number } | undefined;
  if (!row || digest(row.snapshot) !== row.snapshotHash || recipient?.id !== recipientId ||
      recipient.destination !== destination || recipient.amountCents !== amountCents)
    throw new Error("The frozen checkout recipient changed; settlement requires review");
}

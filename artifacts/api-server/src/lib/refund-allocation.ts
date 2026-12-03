/**
 * A refund returns the same fraction of a separate courier transfer as the
 * fraction refunded to the customer. Round once at the cumulative total, not
 * once per refund, so several partial refunds reconcile to the full transfer.
 */
export function courierReversalTarget(payoutCents: number, refundedCents: number, paidCents: number) {
  if (!Number.isSafeInteger(payoutCents) || !Number.isSafeInteger(refundedCents) ||
      !Number.isSafeInteger(paidCents) || payoutCents < 0 ||
      refundedCents < 0 || paidCents <= 0 || refundedCents > paidCents) {
    throw new Error("Invalid courier reversal amounts");
  }
  return Math.round(payoutCents * refundedCents / paidCents);
}
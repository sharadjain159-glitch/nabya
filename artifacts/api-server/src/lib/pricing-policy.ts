import type { MarketplacePricingSnapshot } from "@workspace/db";
/** Immutable quote terms. Changing configuration only affects new quotes. */
export const INITIAL_COMMISSION_PERCENT = 14;
export const CUSTOMER_PLATFORM_FEE_CENTS = 220;
export const COURIER_COMMISSION_PERCENT = 20;

export type PricingSnapshot = MarketplacePricingSnapshot;

export function createPricingSnapshot(commissionPercent: number): PricingSnapshot {
  if (!Number.isFinite(commissionPercent) || commissionPercent < 0 ||
      commissionPercent > 100) throw new Error("Invalid commission percentage");
  return {
    version: `nabya-quote-v1:p${commissionPercent}:r${commissionPercent}:c${COURIER_COMMISSION_PERCENT}:f${CUSTOMER_PLATFORM_FEE_CENTS}`,
    currency: "aud",
    providerCommissionPercent: commissionPercent,
    rideCommissionPercent: commissionPercent,
    courierCommissionPercent: COURIER_COMMISSION_PERCENT,
    customerPlatformFeeCents: CUSTOMER_PLATFORM_FEE_CENTS,
    providerCommissionBase: "subtotal_excluding_delivery_and_customer_fee",
    rideCommissionBase: "fare_excluding_customer_fee",
  };
}

export function commissionInCents(baseCents: number, ratePercent: number) {
  if (!Number.isSafeInteger(baseCents) || baseCents < 0 ||
      !Number.isFinite(ratePercent) || ratePercent < 0 || ratePercent > 100) {
    throw new Error("Invalid commission inputs");
  }
  // Percentage precision is bounded to hundredths, matching marketplace_settings.
  const basisPoints = Math.round(ratePercent * 100);
  if (!Number.isSafeInteger(baseCents * basisPoints)) {
    throw new Error("Commission exceeds safe integer range");
  }
  return Math.floor((baseCents * basisPoints + 5000) / 10000);
}

export function quotedCustomerFee(snapshot: PricingSnapshot | null | undefined) {
  // Legacy quotes predate policy snapshots; their original fixed fee was A$2.20.
  const fee = snapshot?.customerPlatformFeeCents ?? CUSTOMER_PLATFORM_FEE_CENTS;
  if (!Number.isSafeInteger(fee) || fee < 0) throw new Error("Invalid quoted customer fee");
  return fee;
}

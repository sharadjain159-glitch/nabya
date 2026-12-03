import { commissionInCents, CUSTOMER_PLATFORM_FEE_CENTS } from "./pricing-policy";

/** Advisory comparison only; NEVER used to price, mutate or settle an order. */
export function reconcileCommissionGst(input: {
  grossBaseCents: number; verifiedUnderlyingGstCents: number | null;
  ratePercent: number; storedCommissionCents: number;
}) {
  for (const n of [input.grossBaseCents, input.storedCommissionCents]) {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid monetary value");
  }
  const currentGrossBaseCalculationCents = commissionInCents(input.grossBaseCents, input.ratePercent);
  if (input.verifiedUnderlyingGstCents === null) {
    return { status: "underlying_gst_unverified" as const, currentGrossBaseCalculationCents,
      financialReadiness: false };
  }
  const gst = input.verifiedUnderlyingGstCents;
  if (!Number.isSafeInteger(gst) || gst < 0 || gst > input.grossBaseCents) throw new Error("Invalid verified GST");
  const gstExclusiveBaseCents = input.grossBaseCents - gst;
  const serviceFeeOnExclusiveBaseCents = commissionInCents(gstExclusiveBaseCents, input.ratePercent);
  return {
    status: "company_service_fee_gst_treatment_requires_review" as const,
    currentGrossBaseCalculationCents,
    storedCommissionCents: input.storedCommissionCents,
    gstExclusiveBaseCents, serviceFeeOnExclusiveBaseCents,
    differenceBeforeCompanyGstCents: input.storedCommissionCents - serviceFeeOnExclusiveBaseCents,
    // An illustration, NOT a tax determination or changed pricing policy.
    illustrativeServiceFeeIfTenPercentGstAddedCents:
      serviceFeeOnExclusiveBaseCents + commissionInCents(serviceFeeOnExclusiveBaseCents, 10),
    financialReadiness: false,
  };
}

export const CUSTOMER_FEE_GST_DISCLOSURE = {
  grossCents: CUSTOMER_PLATFORM_FEE_CENTS, exclusiveCents: 200, gstCents: 20,
  source: "owner-approved Platform Terms 22 October 2026",
};

/**
 * Isolated development accounting model. NOT imported by checkout, Stripe,
 * settlement, receipts or production routes. No activation flag or executor.
 * All values are integer AUD cents; frozen outputs must not reprice history.
 */
export const TAX_PREVIEW_VERSION = "nabya-gst-exclusive-plus-gst-DRAFT-v1";
export const COURIER_TAX_PREVIEW_VERSION = "nabya-courier-80-base-20-gst-inclusive-DRAFT-v2";
type Kind = "merchant" | "ride" | "courier";
type Treatment = "taxable" | "gst_free" | "input_taxed" | "not_registered";
export interface SupplierTaxFacts {
  registration: "registered" | "not_registered" | "unknown";
  evidenceRef: string;
  verifiedAt: string;
}
export interface TaxLine {
  id: string;
  grossCents: number;
  underlyingGstCents: number;
  treatment: Treatment;
}
export interface CommissionTaxInput {
  kind: Kind;
  supplier: SupplierTaxFacts;
  lines: TaxLine[];
  nabyaGstRegistrationVerified: boolean;
}
function cents(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid AUD cents");
  return n;
}
function total(values: number[]) {
  return cents(values.reduce((a, b) => a + cents(b), 0));
}
function ratio(value: number, numerator: number, denominator: number) {
  cents(value); cents(numerator);
  if (!Number.isSafeInteger(denominator) || denominator <= 0) throw new Error("Invalid denominator");
  const result = (BigInt(value) * BigInt(numerator) * 2n + BigInt(denominator)) /
    (BigInt(denominator) * 2n);
  return cents(Number(result));
}
function evidence(supplier: SupplierTaxFacts) {
  if (!["registered", "not_registered"].includes(supplier.registration) ||
      !supplier.evidenceRef.trim() || !Number.isFinite(Date.parse(supplier.verifiedAt))) {
    throw new Error("Verified supplier GST evidence required");
  }
}
export function previewCommissionTax(input: CommissionTaxInput) {
  if (!["merchant", "ride", "courier"].includes(input.kind)) throw new Error("Unknown role");
  evidence(input.supplier);
  if (input.nabyaGstRegistrationVerified !== true) throw new Error("NABYA GST registration evidence required");
  if (!input.lines.length) throw new Error("Verified line-level tax facts required");
  const ids = new Set<string>();
  for (const line of input.lines) {
    if (!line.id.trim() || ids.has(line.id)) throw new Error("Unique tax line IDs required");
    ids.add(line.id);
    cents(line.grossCents); cents(line.underlyingGstCents);
    if (!["taxable", "gst_free", "input_taxed", "not_registered"].includes(line.treatment) ||
        line.underlyingGstCents > line.grossCents ||
        (line.grossCents > 0 && line.underlyingGstCents === line.grossCents)) throw new Error("Invalid tax facts");
    if (input.supplier.registration === "not_registered") {
      if (line.treatment !== "not_registered" || line.underlyingGstCents !== 0)
        throw new Error("Nonregistered supplier cannot charge GST");
    } else if (line.treatment === "not_registered") throw new Error("Inconsistent registration");
    if (line.treatment !== "taxable" && line.underlyingGstCents !== 0)
      throw new Error("GST-free/input-taxed supplies cannot contain GST");
    // Accept the one-cent invoice allocation difference, not an inferred /1.1.
    if (line.treatment === "taxable" &&
        Math.abs(line.underlyingGstCents - ratio(line.grossCents, 1, 11)) > 1)
      throw new Error("Taxable GST amount inconsistent with verified inclusive price");
  }
  const grossCents = total(input.lines.map(l => l.grossCents));
  const underlyingGstCents = total(input.lines.map(l => l.underlyingGstCents));
  const exclusiveBaseCents = grossCents - underlyingGstCents;
  const ratePercent = input.kind === "courier" ? 20 : 14;
  const courierExclusiveEntitlementCents = input.kind === "courier"
    ? ratio(exclusiveBaseCents, 80, 100) : null;
  // GST on NABYA's commission comes OUT OF its 20% retention. Underlying
  // supplier GST is passed through separately, not part of NABYA's revenue.
  const courierRetentionCents = courierExclusiveEntitlementCents === null
    ? null : exclusiveBaseCents - courierExclusiveEntitlementCents;
  const commissionExclusiveCents = courierRetentionCents === null
    ? ratio(exclusiveBaseCents, ratePercent, 100)
    : courierRetentionCents - ratio(courierRetentionCents, 1, 11);
  const commissionGstCents = courierRetentionCents === null
    ? ratio(commissionExclusiveCents, 1, 10) : ratio(courierRetentionCents, 1, 11);
  const deductionCents = total([commissionExclusiveCents, commissionGstCents]);
  const supplierNetCents = grossCents - deductionCents;
  const ledger = [
    { account: "supplier_payable", debitCents: deductionCents, creditCents: 0 },
    { account: "commission_revenue_ex_gst", debitCents: 0, creditCents: commissionExclusiveCents },
    { account: "nabya_gst_payable", debitCents: 0, creditCents: commissionGstCents },
  ];
  return {
    version: input.kind === "courier" ? COURIER_TAX_PREVIEW_VERSION : TAX_PREVIEW_VERSION,
    currency: "AUD" as const, kind: input.kind,
    executable: false as const, authority: "contract_notice_consent_PENDING" as const,
    supplier: { ...input.supplier }, lines: input.lines.map(l => ({ ...l })),
    grossCents, underlyingGstCents, exclusiveBaseCents, ratePercent,
    commissionGstTreatment: input.kind === "courier" ? "included_in_retained_20_percent" as const
      : "plus_applicable_10_percent" as const,
    courierExclusiveEntitlementCents,
    courierUnderlyingGstPassThroughCents: input.kind === "courier" ? underlyingGstCents : null,
    commissionExclusiveCents, commissionGstCents, deductionCents, supplierNetCents, ledger,
    // The customer fee is NOT deducted from this supplier or charged again here.
    customerPlatformFee: { exclusiveCents: 200, gstCents: 20, inclusiveCents: 220, chargedHere: false },
    // Separate receivable/revenue/GST supply, never a second supplier deduction.
    customerFeeLedgerDraft: [
      { account: "customer_fee_receivable", debitCents: 220, creditCents: 0 },
      { account: "customer_platform_revenue_ex_gst", debitCents: 0, creditCents: 200 },
      { account: "nabya_gst_payable", debitCents: 0, creditCents: 20 },
    ],
    disclosure: input.kind === "courier"
      ? "Courier receives 80% of the verified GST-exclusive separate delivery base, plus any verified underlying supplier GST. NABYA retains the other 20%, INCLUSIVE of GST on its own taxable commission. No additional commission GST deduction. Draft only."
      : "14% of verified GST-exclusive goods/service/ride base PLUS 10% GST on NABYA's commission. Draft only; not a payment-method surcharge.",
  };
}
export type FrozenTaxPreview = ReturnType<typeof previewCommissionTax>;

/** Draft of NABYA's own commission supply, NOT an underlying supplier/RCTI invoice. */
export function draftCommissionInvoice(snapshot: FrozenTaxPreview, details: {
  invoiceNumber: string; issueDate: string; supplierName: string; supplierAbn: string;
  recipientIdentity: string;
}) {
  if (![TAX_PREVIEW_VERSION, COURIER_TAX_PREVIEW_VERSION].includes(snapshot.version) || snapshot.executable !== false ||
      !details.invoiceNumber.trim() || !Number.isFinite(Date.parse(details.issueDate)) ||
      !details.supplierName.trim() || !/^\d{11}$/.test(details.supplierAbn) ||
      !details.recipientIdentity.trim()) throw new Error("Complete draft invoice identity required");
  return { ...details, heading: "DRAFT TAX INVOICE — NOT ISSUED",
    quantity: 1, status: "DRAFT_NOT_ISSUED" as const, currency: snapshot.currency,
    description: "NABYA commission service (not the independent supplier's underlying supply)",
    taxable: true, exclusiveCents: snapshot.commissionExclusiveCents,
    gstCents: snapshot.commissionGstCents, totalCents: snapshot.deductionCents,
    pricingVersion: snapshot.version, executable: false as const };
}

/**
 * Cumulative pro-rata credit proposal from FROZEN original commission/GST.
 * Full credit exactly restores both components. Never recompute at new rates.
 * Caller must persist prior cumulative state and idempotency key atomically
 * before any future executor; this module cannot issue a refund or reversal.
 * Item-specific tax adjustments need separately verified credit-note facts.
 */
export function previewCommissionCredit(snapshot: FrozenTaxPreview,
  previousReturnedGrossCents: number, cumulativeReturnedGrossCents: number, creditKey: string) {
  if (![TAX_PREVIEW_VERSION, COURIER_TAX_PREVIEW_VERSION].includes(snapshot.version) ||
      !creditKey.trim() || snapshot.grossCents <= 0 ||
      cents(previousReturnedGrossCents) > cents(cumulativeReturnedGrossCents) ||
      cumulativeReturnedGrossCents > snapshot.grossCents) throw new Error("Invalid cumulative credit");
  const component = (n: number, returned: number) => ratio(n, returned, snapshot.grossCents);
  const exclusiveCents = component(snapshot.commissionExclusiveCents, cumulativeReturnedGrossCents) -
    component(snapshot.commissionExclusiveCents, previousReturnedGrossCents);
  const gstCents = component(snapshot.commissionGstCents, cumulativeReturnedGrossCents) -
    component(snapshot.commissionGstCents, previousReturnedGrossCents);
  return { status: "DRAFT_CREDIT_NOT_EXECUTED" as const, creditKey, exclusiveCents, gstCents,
    totalCents: exclusiveCents + gstCents, executable: false as const,
    ledger: [
      { account: "commission_revenue_ex_gst", debitCents: exclusiveCents, creditCents: 0 },
      { account: "nabya_gst_payable", debitCents: gstCents, creditCents: 0 },
      { account: "supplier_payable", debitCents: 0, creditCents: exclusiveCents + gstCents },
    ],
    customerFeeRefundedHere: false, paymentProcessorFeesReversedHere: false };
}

/** All methods, not just named card networks: no renamed card surcharge. */
export function requireZeroPaymentMethodSurcharge(value: number) {
  if (value !== 0) throw new Error("Payment-method surcharges prohibited by NABYA policy");
  return 0;
}

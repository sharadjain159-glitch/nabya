import { createHash } from "node:crypto";
import { LEGAL_DIGEST } from "./legal-consent";
import { previewCommissionTax, type CommissionTaxInput } from "./commission-tax-preview";

export type FeeScope = "merchant" | "ride" | "courier";
export type ProviderSubject = {
  id: string; ownerId: string; role: "provider" | "courier_driver"; scope: FeeScope;
  cohort: "existing" | "new";
};
export function digest(value: unknown): string {
  const canonical = (v: any): any => Array.isArray(v) ? v.map(canonical) :
    v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}
export function timestamp(value: string): number {
  const n = Date.parse(value);
  if (!Number.isFinite(n)) throw new Error("Valid timestamp required");
  return n;
}
export interface FeeProposal {
  id: string;
  subjectId: string;
  scope: FeeScope;
  legalPackageDigest: string;
  percent: 14 | 20;
  commissionGst: "plus_applicable_10_percent" | "included_in_retained_20_percent";
  basis: "verified_gst_exclusive";
  effectiveAt: string;
  disclosure: string;
  hash: string;
}
/** Supplementary DRAFT proposal; never modifies or substitutes lawyer-approved text. */
export function makeFeeProposal(subject: ProviderSubject, id: string, effectiveAt: string): FeeProposal {
  timestamp(effectiveAt);
  const percent: 14 | 20 = subject.scope === "courier" ? 20 : 14;
  const body = { id, subjectId: subject.id, scope: subject.scope,
    legalPackageDigest: LEGAL_DIGEST, percent,
    commissionGst: (subject.scope === "courier" ? "included_in_retained_20_percent"
      : "plus_applicable_10_percent") as FeeProposal["commissionGst"], basis: "verified_gst_exclusive" as const,
    effectiveAt, disclosure: subject.scope === "courier"
      ? "DRAFT — NOT A SENT NOTICE OR AMENDMENT. Courier receives 80% of the verified GST-exclusive separate delivery base plus verified underlying supplier GST. NABYA retains 20% of that base INCLUSIVE of GST on its own taxable commission. A$100 base: courier A$80; NABYA A$20 = A$18.18 revenue + A$1.82 GST. No extra GST deduction from courier or customer. Customer platform fee A$2.20 inclusive remains separate and once-only."
      : `DRAFT — NOT A SENT NOTICE OR AMENDMENT. ${percent}% of the relevant verified GST-exclusive ` +
      `${subject.scope === "ride" ? "ride fare" : "goods/service price (excluding separate delivery)"}` +
      ` PLUS 10% GST on NABYA's taxable commission. On A$100 excluding supplier GST: commission A$${percent.toFixed(2)}` +
      ` + NABYA GST A$${(percent / 10).toFixed(2)}. Customer platform fee A$2.20 including GST is separate, charged once.` };
  return { ...body, hash: digest(body) };
}
export interface FeeAuthority {
  proposalHash: string;
  subjectId: string;
  reviewerId: string;
  evidenceRef: string;
  reviewedAt: string;
  contractualBasisConfirmed: boolean;
  noticeRequired: boolean;
  notBefore: string;
}
export interface FeeAcceptance {
  subjectId: string; ownerId: string; role: ProviderSubject["role"];
  proposalHash: string; acceptedAt: string; explicitPlusGst?: true;
  commissionGstTreatment?: FeeProposal["commissionGst"];
}
export function verifyFeeAuthority(subject: ProviderSubject, proposal: FeeProposal,
  authority: FeeAuthority, acceptance: FeeAcceptance, noticeHash: string | null, at: string) {
  const { hash, ...body } = proposal;
  if (digest(body) !== hash || proposal.subjectId !== subject.id || proposal.scope !== subject.scope ||
      proposal.percent !== (subject.scope === "courier" ? 20 : 14) ||
      proposal.basis !== "verified_gst_exclusive" ||
      proposal.commissionGst !== (subject.scope === "courier"
        ? "included_in_retained_20_percent" : "plus_applicable_10_percent") ||
      proposal.legalPackageDigest !== LEGAL_DIGEST)
    throw new Error("Fee proposal mismatch");
  if (!authority.contractualBasisConfirmed || !authority.reviewerId.trim() || !authority.evidenceRef.trim() ||
      authority.subjectId !== subject.id || authority.proposalHash !== hash ||
      timestamp(authority.reviewedAt) > timestamp(at))
    throw new Error("Provider-specific contractual review required");
  if (authority.noticeRequired && noticeHash !== hash) throw new Error("Matching notice evidence required");
  if (acceptance.ownerId !== subject.ownerId || acceptance.subjectId !== subject.id ||
      acceptance.role !== subject.role || acceptance.proposalHash !== hash ||
      (subject.scope === "courier"
        ? acceptance.commissionGstTreatment !== "included_in_retained_20_percent" || acceptance.explicitPlusGst === true
        : acceptance.explicitPlusGst !== true ||
          (acceptance.commissionGstTreatment !== undefined && acceptance.commissionGstTreatment !== "plus_applicable_10_percent")) ||
      timestamp(acceptance.acceptedAt) > timestamp(at))
    throw new Error("Explicit matching provider acceptance required");
  if (timestamp(at) < Math.max(timestamp(proposal.effectiveAt), timestamp(authority.notBefore)))
    throw new Error("Prospective effective/notice period not complete");
  // Owner selected the conservative courier design, not a legal determination.
  // Provider-specific professional review, notice and consent remain mandatory.
}

/** Owner-selected development design; NOT proof of contractual/tax clearance. */
export function courierAllocationExamples(registration: "registered" | "not_registered", gross: number, gst: number) {
  const facts: CommissionTaxInput = { kind: "courier", nabyaGstRegistrationVerified: true,
    supplier: { registration, evidenceRef: "synthetic-example", verifiedAt: "2026-10-23T00:00:00Z" },
    lines: [{ id: "delivery", grossCents: gross, underlyingGstCents: gst,
      treatment: registration === "not_registered" ? "not_registered" : "taxable" }] };
  const p = previewCommissionTax(facts);
  return { grossCents: gross, gstExclusiveBaseCents: p.exclusiveBaseCents,
    commissionExclusiveCents: p.commissionExclusiveCents, commissionGstCents: p.commissionGstCents,
    totalRetainedCents: p.deductionCents, courierExclusiveEntitlementCents: p.courierExclusiveEntitlementCents,
    underlyingGstPassThroughCents: gst, courierNetCents: p.supplierNetCents,
    selectedPolicy: "80_percent_exclusive_base_20_percent_retention_gst_included",
    contractualResolution: "qualified_review_required", executable: false };
}

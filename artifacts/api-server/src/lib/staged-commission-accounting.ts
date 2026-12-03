import { randomUUID } from "node:crypto";
import { reviewSyntheticSettlement, type SyntheticSettlementStatement } from "./staged-settlement-review";
import { SyntheticTaxStore } from "./synthetic-tax-store";
import { makeFeeProposal, verifyFeeAuthority, timestamp,
  type ProviderSubject, type FeeAuthority, type FeeAcceptance, type FeeProposal } from "./provider-fee-agreements";
import { previewCommissionTax, draftCommissionInvoice, requireZeroPaymentMethodSurcharge,
  type TaxLine, type SupplierTaxFacts } from "./commission-tax-preview";

type Actor = { id: string; role: "operator" | "provider" | "courier_driver" | "customer" };
export type TaxEvidence = {
  id: string; subjectId: string; supplier: SupplierTaxFacts;
  validFrom: string; validUntil: string; nabyaRegistered: boolean; nabyaEvidenceRef: string;
};
type Recipient = { id: string; subjectId: string; mode: "test"; livemode: false;
  eligible: boolean; evidenceRef: string; verifiedAt: string; validUntil: string };
export interface StageOrder {
  id: string; subjectId: string; proposalId: string; taxEvidenceId: string;
  recipientId: string; category: "food" | "pharmacy" | "rides" | "groceries" | "parcels" | "laundry" | "trades" | "shopping";
  lines: (TaxLine & { component: "provider_item" | "ride_fare" | "separate_delivery" })[];
  paymentMethodSurchargeCents: number;
}
type Journal = { account: string; debitCents: number; creditCents: number }[];
export type StagedSnapshot = {
  id: string; subjectId: string; ownerId: string; at: string; environment: "synthetic";
  proposal: FeeProposal; acceptance: FeeAcceptance; authority: FeeAuthority; taxEvidence: TaxEvidence;
  calculation: ReturnType<typeof previewCommissionTax>; invoice: ReturnType<typeof draftCommissionInvoice>;
  journal: Journal; stripeDraft: {
    execution: "FORBIDDEN"; livemode: false; currency: "aud"; amount: number;
    applicationFeeAmount: number; destinationNetCents: number; destinationAlias: string;
    lineItems: { label: string; amountCents: number }[];
  };
};
const money = (n: number) => {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid integer cents");
  return n;
};
function roundedRatio(amount: number, numerator: number, denominator: number) {
  money(amount); money(numerator);
  if (!Number.isSafeInteger(denominator) || denominator <= 0) throw new Error("Invalid tax base");
  return money(Number((BigInt(amount) * BigInt(numerator) * 2n + BigInt(denominator)) /
    (BigInt(denominator) * 2n)));
}
function validateJournal(rows: Journal) {
  let debit = 0, credit = 0;
  for (const r of rows) { debit = money(debit + money(r.debitCents)); credit = money(credit + money(r.creditCents)); }
  if (debit !== credit) throw new Error("Unbalanced journal");
}

/**
 * Synthetic staging application service, NEVER mounted by the marketplace app.
 * Actors/authority/tax proofs are SYNTHETIC fixtures, not Clerk identities or
 * verified professional advice. No real send, Stripe SDK or execution method.
 */
export class StagedCommissionAccounting {
  constructor(private store: SyntheticTaxStore, private now = () => new Date().toISOString()) {}
  private actor(actor: Actor) {
    if (!actor.id.startsWith("synthetic-")) throw new Error("Synthetic actor required");
  }
  private operator(actor: Actor) {
    this.actor(actor);
    if (actor.role !== "operator") throw new Error("Operator required");
  }
  private owner(actor: Actor, subjectId: string) {
    this.actor(actor);
    const subject = this.store.get<ProviderSubject>("subject", subjectId);
    if (actor.id !== subject.ownerId || actor.role !== subject.role) throw new Error("Owned role required");
    return subject;
  }
  private audit(actor: Actor, action: string, subjectId: string, reference: string) {
    this.store.append("audit", randomUUID(), { actorId: actor.id, action, subjectId,
      reference, at: this.now(), environment: "synthetic", externalEffects: false });
  }
  seedSubject(actor: Actor, subject: ProviderSubject) {
    this.operator(actor);
    if (!subject.id.startsWith("synthetic-") || !subject.ownerId.startsWith("synthetic-") ||
        !["merchant", "ride", "courier"].includes(subject.scope) ||
        !["new", "existing"].includes(subject.cohort) ||
        subject.role !== (subject.scope === "merchant" ? "provider" : "courier_driver"))
      throw new Error("Synthetic subject with distinct valid role required");
    this.store.atomic(`synthetic-seed:${subject.id}`, { actor, subject }, () => {
      this.store.append("subject", subject.id, subject); this.audit(actor, "seed_subject", subject.id, subject.id);
      return { environment: "synthetic" };
    });
  }
  prepareProposal(actor: Actor, subjectId: string, id: string, effectiveAt: string) {
    this.operator(actor);
    if (!id.startsWith("synthetic-")) throw new Error("Synthetic proposal ID required");
    return this.store.atomic(`synthetic-proposal:${id}`, { actor, subjectId, id, effectiveAt }, () => {
      const subject = this.store.get<ProviderSubject>("subject", subjectId);
      const proposal = makeFeeProposal(subject, id, effectiveAt);
      this.store.append("proposal", id, proposal);
      this.audit(actor, "prepare_draft_no_send", subjectId, proposal.hash);
      return proposal;
    });
  }
  recordAuthority(actor: Actor, proposalId: string, proof: FeeAuthority) {
    this.operator(actor);
    const p = this.store.get<FeeProposal>("proposal", proposalId);
    if (proof.proposalHash !== p.hash || proof.subjectId !== p.subjectId ||
        !proof.contractualBasisConfirmed || !proof.evidenceRef.trim() || !proof.reviewerId.trim() ||
        timestamp(proof.reviewedAt) > timestamp(this.now())) throw new Error("Matching review evidence required");
    timestamp(proof.notBefore);
    return this.store.atomic(`synthetic-authority:${p.hash}`, { actor, proof }, () => {
      this.store.append("authority", p.hash, proof);
      this.audit(actor, "record_synthetic_review", p.subjectId, p.hash);
      return { environment: "synthetic" };
    });
  }
  /** Records simulated notice evidence; NEVER sends or schedules a message. */
  recordNotice(actor: Actor, proposalId: string, evidenceRef: string) {
    this.operator(actor);
    const p = this.store.get<FeeProposal>("proposal", proposalId);
    if (!evidenceRef.trim()) throw new Error("Notice evidence required");
    return this.store.atomic(`synthetic-notice:${p.hash}`, { actor, proposalId, evidenceRef }, () => {
      const result = { proposalHash: p.hash, evidenceRef, recordedAt: this.now(), simulated: true };
      this.store.append("notice", p.hash, result);
      this.audit(actor, "record_simulated_notice", p.subjectId, p.hash); return result;
    });
  }
  accept(actor: Actor, subjectId: string, proposalId: string, displayedHash: string, explicitFeeTreatment: boolean) {
    const subject = this.owner(actor, subjectId);
    const p = this.store.get<FeeProposal>("proposal", proposalId);
    if (p.subjectId !== subjectId || displayedHash !== p.hash || explicitFeeTreatment !== true)
      throw new Error("Explicit displayed fee proposal acceptance required");
    this.store.get<FeeAuthority>("authority", p.hash);
    return this.store.atomic(`synthetic-accept:${subjectId}:${p.hash}`,
      // Preserve old merchant/ride replay payloads; courier's new disclosure hash
      // requires a distinct acceptance and cannot reuse a plus-GST receipt.
      { actor, subjectId, proposalId, displayedHash,
        ...(p.scope === "courier" ? { explicitInclusiveGst: explicitFeeTreatment }
          : { explicitPlusGst: explicitFeeTreatment }) }, () => {
        const record: FeeAcceptance = { subjectId, ownerId: subject.ownerId, role: subject.role,
          proposalHash: p.hash, acceptedAt: this.now(), commissionGstTreatment: p.commissionGst,
          ...(p.scope === "courier" ? {} : { explicitPlusGst: true as const }) };
        this.store.append("acceptance", `${subjectId}:${p.hash}`, record);
        this.audit(actor, "explicit_fee_acceptance", subjectId, p.hash); return record;
      });
  }
  recordTaxEvidence(actor: Actor, evidence: TaxEvidence) {
    this.operator(actor);
    this.store.get("subject", evidence.subjectId);
    if (!evidence.id.startsWith("synthetic-") || !evidence.supplier.evidenceRef.trim() ||
        !evidence.nabyaEvidenceRef.trim() || timestamp(evidence.supplier.verifiedAt) > timestamp(this.now()) ||
        timestamp(evidence.validFrom) > timestamp(evidence.validUntil)) throw new Error("Invalid synthetic tax evidence");
    return this.store.atomic(`synthetic-tax:${evidence.id}`, { actor, evidence }, () => {
      this.store.append("tax", evidence.id, evidence);
      this.audit(actor, "record_synthetic_tax_evidence", evidence.subjectId, evidence.id);
      return { environment: "synthetic" };
    });
  }
  recordRecipient(actor: Actor, recipient: Recipient) {
    this.operator(actor); this.store.get("subject", recipient.subjectId);
    if (!recipient.id.startsWith("synthetic-account-") || recipient.mode !== "test" ||
        recipient.livemode !== false || !recipient.evidenceRef.trim() ||
        timestamp(recipient.verifiedAt) > timestamp(this.now())) throw new Error("Synthetic TEST recipient only");
    timestamp(recipient.validUntil);
    return this.store.atomic(`synthetic-recipient:${recipient.id}`, { actor, recipient }, () => {
      this.store.append("recipient", recipient.id, recipient);
      this.audit(actor, "record_synthetic_recipient", recipient.subjectId, recipient.id);
      return { environment: "synthetic" };
    });
  }
  stageOrder(actor: Actor, order: StageOrder): StagedSnapshot {
    this.operator(actor);
    if (!order.id.startsWith("synthetic-")) throw new Error("Synthetic order ID required");
    return this.store.atomic(`synthetic-order:${order.id}`, { actor, order }, () => {
      const subject = this.store.get<ProviderSubject>("subject", order.subjectId);
      const proposal = this.store.get<FeeProposal>("proposal", order.proposalId);
      const authority = this.store.get<FeeAuthority>("authority", proposal.hash);
      const acceptance = this.store.get<FeeAcceptance>("acceptance", `${subject.id}:${proposal.hash}`);
      let noticeHash: string | null = null;
      if (authority.noticeRequired) noticeHash = this.store.get<{ proposalHash: string }>("notice", proposal.hash).proposalHash;
      const at = this.now();
      verifyFeeAuthority(subject, proposal, authority, acceptance, noticeHash, at);
      // Caller cannot choose an older agreement after a replacement has been
      // explicitly accepted AND has reached its reviewed effective/notice date.
      const effective = this.store.list<FeeProposal>("proposal").filter(p => {
        if (p.subjectId !== subject.id) return false;
        try {
          const a = this.store.get<FeeAuthority>("authority", p.hash);
          const accepted = this.store.get<FeeAcceptance>("acceptance", `${subject.id}:${p.hash}`);
          const notice = a.noticeRequired ? this.store.get<{ proposalHash: string }>("notice", p.hash).proposalHash : null;
          verifyFeeAuthority(subject, p, a, accepted, notice, at);
          return true;
        } catch { return false; }
      }).sort((a, b) => timestamp(b.effectiveAt) - timestamp(a.effectiveAt));
      if (effective[0]?.hash !== proposal.hash ||
          (effective[1] && effective[0].effectiveAt === effective[1].effectiveAt))
        throw new Error("Latest unambiguous accepted effective agreement required");
      requireZeroPaymentMethodSurcharge(order.paymentMethodSurchargeCents);
      const categories = ["food", "pharmacy", "rides", "groceries", "parcels", "laundry", "trades", "shopping"];
      const component = subject.scope === "ride" ? "ride_fare" :
        subject.scope === "courier" ? "separate_delivery" : "provider_item";
      if (!categories.includes(order.category) || (subject.scope === "ride") !== (order.category === "rides") ||
          !order.lines.length || order.lines.some(l => l.component !== component))
        throw new Error("Role/category/base component mismatch");
      const taxEvidence = this.store.get<TaxEvidence>("tax", order.taxEvidenceId);
      if (taxEvidence.subjectId !== subject.id || timestamp(taxEvidence.validFrom) > timestamp(at) ||
          timestamp(taxEvidence.validUntil) < timestamp(at)) throw new Error("Current subject tax evidence required");
      const recipient = this.store.get<Recipient>("recipient", order.recipientId);
      if (recipient.subjectId !== subject.id || recipient.mode !== "test" || recipient.livemode !== false ||
          !recipient.eligible || timestamp(recipient.validUntil) < timestamp(at))
        throw new Error("Owned eligible TEST recipient evidence required");
      const calculation = previewCommissionTax({ kind: subject.scope, supplier: taxEvidence.supplier,
        nabyaGstRegistrationVerified: taxEvidence.nabyaRegistered, lines: order.lines });
      if (calculation.grossCents <= 0 || calculation.supplierNetCents < 0)
        throw new Error("Positive goods/service amount required");
      const invoice = draftCommissionInvoice(calculation, { invoiceNumber: `DRAFT-${order.id}`,
        issueDate: at, supplierName: "NABYA Pty Ltd", supplierAbn: "21702890784", recipientIdentity: subject.id });
      const journal: Journal = [
        { account: "customer_receivable", debitCents: calculation.grossCents, creditCents: 0 },
        { account: "supplier_payable", debitCents: 0, creditCents: calculation.grossCents },
        ...calculation.ledger, ...calculation.customerFeeLedgerDraft,
      ];
      validateJournal(journal);
      const stripeDraft: StagedSnapshot["stripeDraft"] = {
        execution: "FORBIDDEN", livemode: false, currency: "aud",
        amount: money(calculation.grossCents + 220), applicationFeeAmount: money(calculation.deductionCents + 220),
        destinationNetCents: calculation.supplierNetCents, destinationAlias: recipient.id,
        lineItems: [{ label: "Goods/services/ride", amountCents: calculation.grossCents },
          { label: "NABYA platform fee (GST inclusive)", amountCents: 220 }],
      };
      if (stripeDraft.amount - stripeDraft.applicationFeeAmount !== stripeDraft.destinationNetCents)
        throw new Error("Stripe allocation does not balance");
      const snapshot: StagedSnapshot = { id: order.id, subjectId: subject.id, ownerId: subject.ownerId,
        at, environment: "synthetic", proposal, authority, acceptance, taxEvidence,
        calculation, invoice, journal, stripeDraft };
      this.store.append("snapshot", order.id, snapshot);
      this.audit(actor, "stage_snapshot_invoice_journal_NO_CHARGE", subject.id, order.id);
      return snapshot;
    });
  }
  history(actor: Actor, subjectId: string) {
    this.owner(actor, subjectId);
    return { environment: "synthetic", acceptances: this.store.list<FeeAcceptance>("acceptance")
      .filter(r => r.subjectId === subjectId),
    snapshots: this.store.list<StagedSnapshot>("snapshot").filter(r => r.subjectId === subjectId) };
  }
  stageSettlement(actor: Actor, input: { id: string; snapshotId: string; statement: SyntheticSettlementStatement }) {
    this.operator(actor);
    if (!input.id.startsWith("synthetic-")) throw new Error("Synthetic settlement required");
    return this.store.atomic(`synthetic-settlement:${input.id}`, { actor, input }, () => {
      const snapshot = this.store.get<StagedSnapshot>("snapshot", input.snapshotId);
      const credits = this.store.list<ReturnType<StagedCommissionAccounting["stageCredit"]>>("credit")
        .filter(c => c.snapshotId === snapshot.id);
      const result = reviewSyntheticSettlement(snapshot, credits, input.statement);
      this.store.append("settlement-review", input.id, result);
      this.audit(actor, "review_settlement_NO_TRANSFER_OR_BANK_PAYOUT", snapshot.subjectId, input.id);
      return result;
    });
  }
  stageCredit(actor: Actor, input: {
    id: string; snapshotId: string;
    cumulativeLines: { id: string; grossCents: number; underlyingGstCents: number }[];
    cumulativeCustomerFeeCents: 0 | 220; approvalRef: string; reason: string;
  }) {
    this.operator(actor);
    if (!input.id.startsWith("synthetic-") || !input.approvalRef.trim() || !input.reason.trim())
      throw new Error("Synthetic approved credit reference/reason required");
    return this.store.atomic(`synthetic-credit:${input.id}`, { actor, input }, () => {
      const s = this.store.get<StagedSnapshot>("snapshot", input.snapshotId);
      const p = s.calculation;
      type Cumulative = { snapshotId: string; cumulativeLines: typeof input.cumulativeLines;
        cumulativeCustomerFeeCents: number; cumulativeCommissionCents: number; cumulativeGstCents: number };
      const previous = this.store.list<Cumulative>("credit").filter(r => r.snapshotId === s.id).at(-1);
      if (![0, 220].includes(input.cumulativeCustomerFeeCents) ||
          input.cumulativeCustomerFeeCents < (previous?.cumulativeCustomerFeeCents ?? 0))
        throw new Error("Customer fee credit cannot regress or be charged twice");
      if (input.cumulativeLines.length !== p.lines.length ||
          new Set(input.cumulativeLines.map(l => l.id)).size !== p.lines.length)
        throw new Error("Every original line requires a unique cumulative return entry");
      let gross = 0, underlying = 0, previousGross = 0;
      for (const original of p.lines) {
        const returned = input.cumulativeLines.find(l => l.id === original.id);
        const prior = previous?.cumulativeLines.find(l => l.id === original.id);
        if (!returned || money(returned.grossCents) > original.grossCents ||
            money(returned.underlyingGstCents) > original.underlyingGstCents ||
            returned.underlyingGstCents > returned.grossCents ||
            returned.grossCents < (prior?.grossCents ?? 0) ||
            returned.underlyingGstCents < (prior?.underlyingGstCents ?? 0) ||
            returned.grossCents - returned.underlyingGstCents <
              (prior ? prior.grossCents - prior.underlyingGstCents : 0) ||
            (returned.grossCents === original.grossCents && returned.underlyingGstCents !== original.underlyingGstCents))
          throw new Error("Invalid or regressing per-line return");
        // Validate returned tax against the ORIGINAL treatment, never a new supplier status.
        if (original.treatment === "taxable" &&
            Math.abs(returned.underlyingGstCents - roundedRatio(returned.grossCents, 1, 11)) > 1)
          throw new Error("Returned taxable line GST mismatch");
        gross = money(gross + returned.grossCents); underlying = money(underlying + returned.underlyingGstCents);
        previousGross = money(previousGross + (prior?.grossCents ?? 0));
      }
      const exclusiveReturned = gross - underlying;
      if (exclusiveReturned > p.exclusiveBaseCents) throw new Error("Returned exclusive base exceeds original");
      const cumulativeCommissionCents = roundedRatio(p.commissionExclusiveCents, exclusiveReturned, p.exclusiveBaseCents);
      const cumulativeGstCents = roundedRatio(p.commissionGstCents, exclusiveReturned, p.exclusiveBaseCents);
      const commissionCredit = cumulativeCommissionCents - (previous?.cumulativeCommissionCents ?? 0);
      const commissionGstCredit = cumulativeGstCents - (previous?.cumulativeGstCents ?? 0);
      const feeCredit = input.cumulativeCustomerFeeCents - (previous?.cumulativeCustomerFeeCents ?? 0);
      const underlyingGrossCredit = gross - previousGross;
      const customerRefundCents = money(underlyingGrossCredit + feeCredit);
      const journal: Journal = [
        { account: "supplier_payable", debitCents: underlyingGrossCredit, creditCents: 0 },
        { account: "customer_receivable", debitCents: 0, creditCents: customerRefundCents },
        { account: "commission_revenue_ex_gst", debitCents: commissionCredit, creditCents: 0 },
        { account: "nabya_gst_payable", debitCents: commissionGstCredit + (feeCredit ? 20 : 0), creditCents: 0 },
        { account: "supplier_payable", debitCents: 0, creditCents: commissionCredit + commissionGstCredit },
        { account: "customer_platform_revenue_ex_gst", debitCents: feeCredit ? 200 : 0, creditCents: 0 },
      ];
      validateJournal(journal);
      const result = { ...input, environment: "synthetic", at: this.now(),
        cumulativeCommissionCents, cumulativeGstCents, customerRefundCents,
        commissionCredit, commissionGstCredit, underlyingGstCreditCents:
          underlying - (previous?.cumulativeLines.reduce((n, l) => n + l.underlyingGstCents, 0) ?? 0),
        invoiceReference: s.invoice.invoiceNumber, creditNoteNumber: `DRAFT-CREDIT-${input.id}`,
        status: "DRAFT_NOT_ISSUED", journal,
        // Processor fees, supplier recovery, transfer reversal and actual refund
        // ordering need reconciliation, not an optimistic automatic retry.
        stripeRefundProposal: { execution: "FORBIDDEN", customerRefundCents,
          applicationFeeCreditCents: commissionCredit + commissionGstCredit + feeCredit,
          supplierRecoveryCents: underlyingGrossCredit - commissionCredit - commissionGstCredit,
          processorFeesAssumedRefunded: false },
      };
      this.store.append("credit", input.id, result);
      this.audit(actor, "stage_credit_note_NO_REFUND", s.subjectId, input.id);
      return result;
    });
  }
}

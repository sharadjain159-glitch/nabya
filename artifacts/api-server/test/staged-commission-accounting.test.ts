import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { SyntheticTaxStore } from "../src/lib/synthetic-tax-store";
import { StagedCommissionAccounting, type TaxEvidence, type StageOrder } from "../src/lib/staged-commission-accounting";
import { courierAllocationExamples, verifyFeeAuthority, type ProviderSubject } from "../src/lib/provider-fee-agreements";

const operator = { id: "synthetic-operator", role: "operator" as const };
function fixture(t: { after(fn: () => void): void }, options: {
  scope?: ProviderSubject["scope"]; registration?: "registered" | "not_registered";
  acceptance?: boolean; notice?: boolean; cohort?: "existing" | "new";
} = {}) {
  let store = new SyntheticTaxStore();
  const directory = store.directory;
  let clock = "2026-10-23T02:00:00Z";
  let app = new StagedCommissionAccounting(store, () => clock);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const scope = options.scope ?? "merchant";
  const subject: ProviderSubject = { id: "synthetic-subject", ownerId: "synthetic-owner",
    scope, role: scope === "merchant" ? "provider" : "courier_driver", cohort: options.cohort ?? "existing" };
  const owner = { id: subject.ownerId, role: subject.role };
  app.seedSubject(operator, subject);
  const proposal = app.prepareProposal(operator, subject.id, "synthetic-proposal", "2026-10-23T01:00:00Z");
  const proof = { proposalHash: proposal.hash, subjectId: subject.id, reviewerId: "synthetic-reviewer",
    evidenceRef: "synthetic-legal-fixture-NOT-ACTUAL-APPROVAL", reviewedAt: "2026-10-23T00:00:00Z",
    contractualBasisConfirmed: true, noticeRequired: true, notBefore: "2026-10-23T01:00:00Z" };
  app.recordAuthority(operator, proposal.id, proof);
  if (options.notice !== false) app.recordNotice(operator, proposal.id, "synthetic-notice-NOT-SENT");
  if (options.acceptance !== false) app.accept(owner, subject.id, proposal.id, proposal.hash, true);
  const tax: TaxEvidence = { id: "synthetic-tax", subjectId: subject.id,
    supplier: { registration: options.registration ?? "registered",
      evidenceRef: "synthetic-ATO-fixture-NOT-VERIFIED-REGISTRY", verifiedAt: "2026-10-23T00:00:00Z" },
    nabyaRegistered: true, nabyaEvidenceRef: "synthetic-NABYA-ATO-fixture",
    validFrom: "2026-10-23T00:00:00Z", validUntil: "2026-10-24T00:00:00Z" };
  app.recordTaxEvidence(operator, tax);
  const recipient = { id: "synthetic-account-1", subjectId: subject.id, mode: "test" as const,
    livemode: false as const, eligible: true, evidenceRef: "synthetic-recipient-NOT-STRIPE",
    verifiedAt: "2026-10-23T00:00:00Z", validUntil: "2026-10-24T00:00:00Z" };
  app.recordRecipient(operator, recipient);
  const order: StageOrder = { id: "synthetic-order", subjectId: subject.id, proposalId: proposal.id,
    taxEvidenceId: tax.id, recipientId: recipient.id,
    category: scope === "ride" ? "rides" : "laundry", paymentMethodSurchargeCents: 0,
    lines: [{ id: "synthetic-line", grossCents: options.registration === "not_registered" ? 10000 : 11000,
      underlyingGstCents: options.registration === "not_registered" ? 0 : 1000,
      treatment: options.registration === "not_registered" ? "not_registered" : "taxable",
      component: scope === "ride" ? "ride_fare" : scope === "courier" ? "separate_delivery" : "provider_item" }] };
  return { get store() { return store; }, get app() { return app; }, subject, owner, proposal, proof, tax, recipient, order,
    setClock(at: string) { clock = at; },
    reopen() { store.close(); store = new SyntheticTaxStore(directory); app = new StagedCommissionAccounting(store, () => clock); } };
}
const credit = (snapshotId: string, id = "synthetic-credit") => ({
  id, snapshotId, cumulativeLines: [{ id: "synthetic-line", grossCents: 11000, underlyingGstCents: 1000 }],
  cumulativeCustomerFeeCents: 220 as const, approvalRef: "synthetic-owner-credit-approval",
  reason: "Synthetic full-return fixture",
});

test("accepted schedule binds invoice, tax journal, supplier net and forbidden Stripe draft", t => {
  const f = fixture(t);
  const s = f.app.stageOrder(operator, f.order);
  assert.equal(s.calculation.commissionExclusiveCents, 1400);
  assert.equal(s.invoice.gstCents, 140); assert.equal(s.invoice.totalCents, 1540);
  assert.equal(s.stripeDraft.amount, 11220); assert.equal(s.stripeDraft.applicationFeeAmount, 1760);
  assert.equal(s.stripeDraft.destinationNetCents, 9460);
  assert.equal(s.stripeDraft.execution, "FORBIDDEN"); assert.equal(s.invoice.status, "DRAFT_NOT_ISSUED");
  assert.equal(s.journal.reduce((n, r) => n + r.debitCents - r.creditCents, 0), 0);
  assert.equal(s.proposal.hash, s.acceptance.proposalHash);
});
test("generic terms/owner pricing approval never stand in for explicit fee acceptance", t => {
  const f = fixture(t, { acceptance: false });
  assert.throws(() => f.app.stageOrder(operator, f.order), /Missing acceptance/);
  assert.equal(f.store.list("snapshot").length, 0);
});
test("ownership, distinct provider/courier roles, explicit acknowledgement and displayed hash", t => {
  const f = fixture(t, { acceptance: false });
  assert.throws(() => f.app.accept({ id: "synthetic-other", role: "provider" }, f.subject.id, f.proposal.id, f.proposal.hash, true), /Owned role/);
  assert.throws(() => f.app.accept({ id: f.owner.id, role: "courier_driver" }, f.subject.id, f.proposal.id, f.proposal.hash, true), /Owned role/);
  assert.throws(() => f.app.accept(f.owner, f.subject.id, f.proposal.id, "different", true), /Explicit/);
  assert.throws(() => f.app.accept(f.owner, f.subject.id, f.proposal.id, f.proposal.hash, false), /Explicit/);
  assert.throws(() => f.app.stageOrder(f.owner, f.order), /Operator/);
  assert.throws(() => f.app.history({ id: "synthetic-other", role: "provider" }, f.subject.id), /Owned role/);
});
test("notices, prospective effective period and current tax evidence fail closed", t => {
  const f = fixture(t, { notice: false });
  assert.throws(() => f.app.stageOrder(operator, f.order), /Missing notice/);
  f.app.recordNotice(operator, f.proposal.id, "synthetic-notice-NOT-SENT");
  f.setClock("2026-10-23T00:30:00Z");
  assert.throws(() => f.app.stageOrder(operator, f.order));
  f.setClock("2026-10-25T00:00:00Z");
  assert.throws(() => f.app.stageOrder(operator, f.order), /Current subject tax evidence/);
});
test("cross-device/reopen acceptance and durable exact replay; changed payload rejected", t => {
  const f = fixture(t);
  const first = f.app.stageOrder(operator, f.order);
  const acceptedAt = f.app.history(f.owner, f.subject.id).acceptances[0].acceptedAt;
  const auditCount = f.store.list("audit").length;
  f.reopen(); f.setClock("2026-10-23T03:00:00Z");
  assert.deepEqual(f.app.stageOrder(operator, f.order), first);
  assert.equal(f.app.accept(f.owner, f.subject.id, f.proposal.id, f.proposal.hash, true).acceptedAt, acceptedAt);
  assert.equal(f.store.list("audit").length, auditCount);
  assert.throws(() => f.app.stageOrder(operator, { ...f.order, paymentMethodSurchargeCents: 1 }), /Idempotency/);
});
test("all eight category role mappings; delivery and platform fee cannot enter merchant base", t => {
  const merchant = fixture(t);
  for (const category of ["food", "pharmacy", "groceries", "parcels", "laundry", "trades", "shopping"] as const) {
    const s = merchant.app.stageOrder(operator, { ...merchant.order, id: `synthetic-${category}`, category });
    assert.equal(s.calculation.ratePercent, 14);
    assert.equal(s.stripeDraft.lineItems.filter(l => l.label.includes("platform")).length, 1);
  }
  assert.throws(() => merchant.app.stageOrder(operator, { ...merchant.order, id: "synthetic-bad-base",
    lines: [{ ...merchant.order.lines[0], component: "separate_delivery" }] }), /base component/);
  assert.throws(() => merchant.app.stageOrder(operator, { ...merchant.order, id: "synthetic-bad-ride", category: "rides" }), /mismatch/);
  const ride = fixture(t, { scope: "ride" });
  assert.equal(ride.app.stageOrder(operator, ride.order).calculation.ratePercent, 14);
});
test("new providers also require reviewed explicit fee acceptance; nonregistered deduction is separate", t => {
  const f = fixture(t, { cohort: "new", registration: "not_registered" });
  const s = f.app.stageOrder(operator, f.order);
  assert.equal(s.calculation.underlyingGstCents, 0);
  assert.equal(s.calculation.deductionCents, 1540); assert.equal(s.calculation.supplierNetCents, 8460);
});
test("owner-selected courier policy funds GST within retention, with supplier GST separate", t => {
  const taxable = courierAllocationExamples("registered", 2200, 200);
  assert.equal(taxable.totalRetainedCents, 400); assert.equal(taxable.courierNetCents, 1800);
  assert.equal(taxable.courierExclusiveEntitlementCents, 1600);
  assert.equal(taxable.underlyingGstPassThroughCents, 200);
  const nonregistered = courierAllocationExamples("not_registered", 10000, 0);
  assert.equal(nonregistered.totalRetainedCents, 2000); assert.equal(nonregistered.courierNetCents, 8000);
  assert.equal(nonregistered.commissionExclusiveCents, 1818); assert.equal(nonregistered.commissionGstCents, 182);
  assert.equal(nonregistered.contractualResolution, "qualified_review_required");
  const f = fixture(t, { scope: "courier" });
  const snapshot = f.app.stageOrder(operator, f.order);
  assert.equal(snapshot.calculation.supplierNetCents, 9000);
  assert.equal(snapshot.calculation.commissionGstTreatment, "included_in_retained_20_percent");
  assert.equal(snapshot.acceptance.explicitPlusGst, undefined);
  assert.equal(snapshot.stripeDraft.execution, "FORBIDDEN");
});
test("missing/unknown tax facts, method surcharges, wrong recipient and mode mixing denied", t => {
  const f = fixture(t);
  assert.throws(() => f.app.stageOrder(operator, { ...f.order, id: "synthetic-surcharge", paymentMethodSurchargeCents: 1 }), /surcharge/);
  assert.throws(() => f.app.recordRecipient(operator, { ...f.recipient, id: "acct_real" }), /Synthetic TEST/);
  assert.throws(() => f.app.recordRecipient(operator, { ...f.recipient, mode: "live" as any, livemode: true as any }), /Synthetic TEST/);
  f.app.recordRecipient(operator, { ...f.recipient, id: "synthetic-account-ineligible", eligible: false });
  assert.throws(() => f.app.stageOrder(operator, { ...f.order, recipientId: "synthetic-account-ineligible" }), /eligible TEST/);
  f.app.recordTaxEvidence(operator, { ...f.tax, id: "synthetic-unknown-tax",
    supplier: { ...f.tax.supplier, registration: "unknown" } });
  assert.throws(() => f.app.stageOrder(operator, { ...f.order, taxEvidenceId: "synthetic-unknown-tax" }), /GST evidence/);
  f.app.recordRecipient(operator, { ...f.recipient, id: "synthetic-account-wrong-owner", subjectId: "synthetic-subject" });
  f.app.seedSubject(operator, { ...f.subject, id: "synthetic-second" });
  f.app.recordRecipient(operator, { ...f.recipient, id: "synthetic-account-second", subjectId: "synthetic-second" });
  assert.throws(() => f.app.stageOrder(operator, { ...f.order, recipientId: "synthetic-account-second" }), /Owned eligible/);
});
test("atomic rollback leaves no snapshot, invoice or success audit after a rejected attempt", t => {
  const f = fixture(t);
  const before = f.store.list("audit").length;
  assert.throws(() => f.app.stageOrder(operator, { ...f.order, lines: [
    { ...f.order.lines[0], grossCents: 11000, underlyingGstCents: 4000 }] }));
  assert.equal(f.store.list("snapshot").length, 0);
  assert.equal(f.store.list("audit").length, before);
  assert.ok(f.app.stageOrder(operator, f.order));
});
test("full credit balances original invoice, tax, customer fee, and destination recovery", t => {
  const f = fixture(t); const s = f.app.stageOrder(operator, f.order);
  const c = f.app.stageCredit(operator, credit(s.id));
  assert.equal(c.customerRefundCents, 11220);
  assert.equal(c.commissionCredit, 1400); assert.equal(c.commissionGstCredit, 140);
  assert.equal(c.underlyingGstCreditCents, 1000);
  assert.equal(c.stripeRefundProposal.applicationFeeCreditCents, 1760);
  assert.equal(c.stripeRefundProposal.supplierRecoveryCents, 9460);
  assert.equal(c.stripeRefundProposal.processorFeesAssumedRefunded, false);
  assert.equal(c.stripeRefundProposal.execution, "FORBIDDEN");
  assert.equal(c.invoiceReference, s.invoice.invoiceNumber);
  assert.equal(c.journal.reduce((n, r) => n + r.debitCents - r.creditCents, 0), 0);
  assert.deepEqual(f.app.stageCredit(operator, credit(s.id)), c);
});
test("mixed-supply partial credits follow returned exclusive lines, not gross pro-rata", t => {
  const f = fixture(t);
  const s = f.app.stageOrder(operator, { ...f.order, lines: [...f.order.lines,
    { id: "synthetic-free", component: "provider_item", treatment: "gst_free", grossCents: 10000, underlyingGstCents: 0 }] });
  assert.equal(s.calculation.deductionCents, 3080);
  const first = f.app.stageCredit(operator, { ...credit(s.id),
    cumulativeCustomerFeeCents: 0,
    cumulativeLines: [{ id: "synthetic-line", grossCents: 0, underlyingGstCents: 0 },
      { id: "synthetic-free", grossCents: 10000, underlyingGstCents: 0 }] });
  assert.equal(first.commissionCredit, 1400); assert.equal(first.commissionGstCredit, 140);
  assert.equal(first.underlyingGstCreditCents, 0);
  f.reopen();
  const second = f.app.stageCredit(operator, { ...credit(s.id, "synthetic-second-credit"),
    cumulativeLines: [{ id: "synthetic-line", grossCents: 11000, underlyingGstCents: 1000 },
      { id: "synthetic-free", grossCents: 10000, underlyingGstCents: 0 }] });
  assert.equal(first.commissionCredit + second.commissionCredit, s.calculation.commissionExclusiveCents);
  assert.equal(first.commissionGstCredit + second.commissionGstCredit, s.calculation.commissionGstCents);
  assert.equal(first.customerRefundCents + second.customerRefundCents, 21220);
});
test("refund over-credit, regressing cumulative tax facts and missing approval denied", t => {
  const f = fixture(t); const s = f.app.stageOrder(operator, f.order);
  assert.throws(() => f.app.stageCredit(operator, { ...credit(s.id), approvalRef: "" }), /approved/);
  assert.throws(() => f.app.stageCredit(operator, { ...credit(s.id), cumulativeLines: [
    { id: "synthetic-line", grossCents: 11001, underlyingGstCents: 1000 }] }), /return/);
  f.app.stageCredit(operator, credit(s.id));
  assert.throws(() => f.app.stageCredit(operator, { ...credit(s.id, "synthetic-regress"),
    cumulativeCustomerFeeCents: 0 }), /regress/);
  assert.throws(() => f.app.stageCredit(operator, { ...credit(s.id, "synthetic-regress-lines"),
    cumulativeLines: [{ id: "synthetic-line", grossCents: 5500, underlyingGstCents: 500 }] }), /return/);
});
test("previous frozen invoice survives new fee proposal; no retrospective repricing", t => {
  const f = fixture(t); const first = f.app.stageOrder(operator, f.order);
  f.app.prepareProposal(operator, f.subject.id, "synthetic-later", "2026-11-01T00:00:00Z");
  const stored = f.app.history(f.owner, f.subject.id).snapshots[0];
  assert.deepEqual(stored, first);
  assert.equal(f.app.stageCredit(operator, credit(first.id)).commissionCredit, 1400);
});
test("unreviewed proposal, wrong review subject and altered proposal cannot acquire authority", t => {
  const f = fixture(t);
  const next = f.app.prepareProposal(operator, f.subject.id, "synthetic-unreviewed", "2026-11-01T00:00:00Z");
  assert.throws(() => f.app.accept(f.owner, f.subject.id, next.id, next.hash, true), /Missing authority/);
  assert.throws(() => f.app.recordAuthority(operator, next.id, { ...f.proof, proposalHash: next.hash,
    contractualBasisConfirmed: false }), /review evidence/);
  assert.throws(() => f.app.recordAuthority(operator, next.id, { ...f.proof, proposalHash: next.hash,
    subjectId: "synthetic-other" }), /review evidence/);
  const a = f.app.history(f.owner, f.subject.id).acceptances[0];
  assert.throws(() => verifyFeeAuthority(f.subject, { ...f.proposal, percent: 20 },
    f.proof, a, f.proposal.hash, "2026-10-23T02:00:00Z"), /proposal mismatch/);
});
test("new accepted effective proposal supersedes old choice only prospectively", t => {
  const f = fixture(t); const first = f.app.stageOrder(operator, f.order);
  const next = f.app.prepareProposal(operator, f.subject.id, "synthetic-next", "2026-10-23T03:00:00Z");
  f.app.recordAuthority(operator, next.id, { ...f.proof, proposalHash: next.hash, notBefore: next.effectiveAt });
  f.app.recordNotice(operator, next.id, "synthetic-next-NOT-SENT");
  f.app.accept(f.owner, f.subject.id, next.id, next.hash, true);
  f.setClock("2026-10-23T04:00:00Z");
  assert.throws(() => f.app.stageOrder(operator, { ...f.order, id: "synthetic-stale-selection" }), /Latest unambiguous/);
  assert.equal(f.app.stageOrder(operator, { ...f.order, id: "synthetic-new-order", proposalId: next.id }).proposal.hash, next.hash);
  assert.deepEqual(f.app.stageOrder(operator, f.order), first);
});
test("fractional-cent cumulative credit conservation survives many tiny returns", t => {
  const f = fixture(t);
  const s = f.app.stageOrder(operator, { ...f.order, lines: [
    { ...f.order.lines[0], grossCents: 55, underlyingGstCents: 5 }] });
  let commission = 0, gst = 0, refund = 0;
  for (let gross = 1; gross <= 55; gross++) {
    const c = f.app.stageCredit(operator, { ...credit(s.id, `synthetic-fraction-${gross}`),
      cumulativeCustomerFeeCents: gross === 55 ? 220 : 0,
      cumulativeLines: [{ id: "synthetic-line", grossCents: gross, underlyingGstCents: Math.round(gross / 11) }] });
    commission += c.commissionCredit; gst += c.commissionGstCredit; refund += c.customerRefundCents;
  }
  assert.equal(commission, s.calculation.commissionExclusiveCents);
  assert.equal(gst, s.calculation.commissionGstCents);
  assert.equal(refund, s.stripeDraft.amount);
});
test("storage stays synthetic/local; only minimized reference metadata in audit records", t => {
  assert.throws(() => new SyntheticTaxStore("/home/runner/workspace"), /isolated|ENOENT/i);
  const f = fixture(t); f.app.stageOrder(operator, f.order);
  assert.match(f.store.directory, /nabya-synthetic-tax-/);
  for (const row of f.store.list<Record<string, unknown>>("audit")) {
    assert.deepEqual(Object.keys(row).sort(),
      ["actorId", "action", "subjectId", "reference", "at", "environment", "externalEffects"].sort());
    assert.equal(row.externalEffects, false);
  }
  assert.throws(() => f.app.history({ id: "real-account", role: "provider" }, f.subject.id), /Synthetic actor/);
});
test("courier GST-free, nonregistered and mixed bases preserve 80 percent without price changes", t => {
  const f = fixture(t, { scope: "courier", registration: "not_registered" });
  const nonregistered = f.app.stageOrder(operator, f.order);
  assert.equal(nonregistered.calculation.deductionCents, 2000);
  assert.equal(nonregistered.calculation.supplierNetCents, 8000);
  assert.equal(nonregistered.stripeDraft.amount, 10220);
  assert.equal(nonregistered.stripeDraft.applicationFeeAmount, 2220);
  const registered = fixture(t, { scope: "courier" });
  const free = registered.app.stageOrder(operator, { ...registered.order, id: "synthetic-free-delivery", lines: [
    { ...registered.order.lines[0], grossCents: 10000, underlyingGstCents: 0, treatment: "gst_free" }] });
  assert.equal(free.calculation.supplierNetCents, 8000);
  const mixed = registered.app.stageOrder(operator, { ...registered.order, id: "synthetic-mixed-delivery", lines: [
    ...registered.order.lines, { id: "synthetic-free", component: "separate_delivery",
      grossCents: 10000, underlyingGstCents: 0, treatment: "gst_free" }] });
  assert.equal(mixed.calculation.grossCents, 21000);
  assert.equal(mixed.calculation.deductionCents, 4000);
  assert.equal(mixed.calculation.supplierNetCents, 17000); // 160 ex-base share + 10 supplier GST.
  assert.equal(mixed.calculation.commissionExclusiveCents + mixed.calculation.commissionGstCents, 4000);
});
test("courier partial/full credits reverse frozen inclusive fee/GST and preserve payout accounting", t => {
  const f = fixture(t, { scope: "courier", registration: "not_registered" });
  const s = f.app.stageOrder(operator, f.order);
  const first = f.app.stageCredit(operator, { ...credit(s.id), cumulativeCustomerFeeCents: 0,
    cumulativeLines: [{ id: "synthetic-line", grossCents: 5000, underlyingGstCents: 0 }] });
  assert.equal(first.commissionCredit, 909); assert.equal(first.commissionGstCredit, 91);
  assert.equal(first.stripeRefundProposal.supplierRecoveryCents, 4000);
  const rest = f.app.stageCredit(operator, { ...credit(s.id, "synthetic-courier-rest"),
    cumulativeLines: [{ id: "synthetic-line", grossCents: 10000, underlyingGstCents: 0 }] });
  assert.equal(first.commissionCredit + rest.commissionCredit, 1818);
  assert.equal(first.commissionGstCredit + rest.commissionGstCredit, 182);
  assert.equal(first.customerRefundCents + rest.customerRefundCents, 10220);
  assert.equal(first.stripeRefundProposal.supplierRecoveryCents + rest.stripeRefundProposal.supplierRecoveryCents, 8000);
  assert.equal(rest.stripeRefundProposal.execution, "FORBIDDEN");
  assert.deepEqual(f.app.stageCredit(operator, { ...credit(s.id, "synthetic-courier-rest"),
    cumulativeLines: [{ id: "synthetic-line", grossCents: 10000, underlyingGstCents: 0 }] }), rest);
});
test("courier rounding conserves cents and never adds commission GST above retention", t => {
  const f = fixture(t, { scope: "courier", registration: "not_registered" });
  for (const value of [1, 2, 3, 5, 7, 55, 101, 9999]) {
    const s = f.app.stageOrder(operator, { ...f.order, id: `synthetic-courier-${value}`,
      lines: [{ ...f.order.lines[0], grossCents: value }] });
    const p = s.calculation;
    assert.equal(p.supplierNetCents, Math.round(value * 0.8));
    assert.equal(p.supplierNetCents + p.deductionCents, value);
    assert.equal(p.commissionExclusiveCents + p.commissionGstCents, p.deductionCents);
  }
});
test("old courier plus-GST acknowledgement cannot authorize inclusive fee schedule", t => {
  const f = fixture(t, { scope: "courier" });
  const accepted = f.app.history(f.owner, f.subject.id).acceptances[0];
  assert.throws(() => verifyFeeAuthority(f.subject, f.proposal, f.proof,
    { ...accepted, commissionGstTreatment: "plus_applicable_10_percent", explicitPlusGst: true },
    f.proposal.hash, "2026-10-23T02:00:00Z"), /acceptance required/);
});

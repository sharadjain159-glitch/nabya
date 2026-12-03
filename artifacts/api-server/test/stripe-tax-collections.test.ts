/** ONLY newly changed adapters; imported older cases are excluded by name filter. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./stripe-tax-accounting.test";
import { StripeTaxAccounting } from "../src/lib/stripe-tax-accounting";
import { assertCollectionBundle, prepareCollectionAllocation } from "../src/lib/stripe-tax-collections";
import { requireGenuineCheckoutAccounting, reconcileStripeTaxWebhook } from "../src/lib/stripe-tax-webhook";

const affinity = "a".repeat(32), secret = "whsec_local_fixture_not_a_credential";
type Fixture = ReturnType<typeof fixture>;
export function ride(mode: "live" | "test" = "live", treatment: "taxable" | "gst_free" | "not_registered" = "taxable") {
  const f = fixture("ride", mode, treatment);
  f.s.collection = { kind: "platform_ride", rootAmountCents: 11220, rootApplicationFeeCents: 0,
    chargeDestination: null, transferGroup: "nabya_ride_resource" };
  Object.assign(f.objects.pi, { application_fee_amount: null, transfer_data: null, transfer_group: "nabya_ride_resource" });
  Object.assign(f.objects.charge, { application_fee: null, transfer: null });
  f.setResource({ customer_id: "fixture-customer", driver_id: f.s.subjectId,
    pricing_snapshot: { customerPlatformFeeCents: 220 }, fare: "110.00",
    commission: (f.s.calculation.deductionCents / 100).toFixed(2),
    driver_earnings: (f.s.calculation.supplierNetCents / 100).toFixed(2) });
  return f;
}
export function transfer(f: Fixture, s = f.s) {
  const ride = s.collection!.kind === "platform_ride";
  const payout = { id: "payout-fixture", payment_id: "attempt", recipient_id: s.subjectId, recipient_type: "courier",
    recipient_owner_id: s.ownerId, amount_cents: s.calculation.supplierNetCents,
    resource_id: "resource", resource_type: ride ? "ride" : "order", stripe_destination_account_id: s.paymentBinding!.destinationAccountId,
    stripe_transfer_id: "tr_separate", stripe_charge_id: "ch_fixture", stripe_transfer_group: s.collection!.transferGroup,
    policy_version: ride ? "ride_driver_v1" : "platform_courier_v1" };
  f.payouts.push(payout);
  f.objects.separateTransfer = { id: "tr_separate", livemode: s.paymentBinding!.mode === "live", currency: "aud",
    amount: s.calculation.supplierNetCents, amount_reversed: 0, destination: s.paymentBinding!.destinationAccountId,
    source_transaction: ride ? "ch_fixture" : null, transfer_group: s.collection!.transferGroup,
    metadata: { payout_id: payout.id, payment_id: "attempt", ...(ride ?
      { ride_id: "resource", recipient_id: s.subjectId, recipient_type: "courier" } :
      { order_id: "resource", settlement_policy: "platform_courier_v1" }) } };
  return payout;
}
export function delivery(mode: "live" | "test" = "live") {
  const f = fixture("merchant", mode), courier = fixture("courier", mode, "taxable", "-courier");
  const root = { rootAmountCents: 22220, rootApplicationFeeCents: 12760,
    chargeDestination: "acct_recipient", transferGroup: "nabya_order_resource" };
  f.s.collection = { ...root, kind: "deferred_merchant" };
  courier.s.collection = { ...root, kind: "deferred_courier" };
  courier.s.paymentBinding!.destinationAccountId = "acct_courier";
  courier.s.stripeDraft.destinationAlias = "acct_courier";
  courier.s.id = "attempt:courier:fixture-subject-courier";
  courier.docs[0].source_id = courier.s.id;
  courier.s.stripeDraft.amount = 11000; courier.s.stripeDraft.applicationFeeAmount = 2000;
  courier.s.journal = courier.s.journal.slice(0, 2).concat(courier.s.calculation.ledger);
  f.docs.push(courier.docs[0]); f.subjects.push(courier.subject);
  f.objects.pi.amount = f.objects.pi.amount_received = 22220;
  f.objects.pi.application_fee_amount = 12760; f.objects.pi.transfer_group = root.transferGroup;
  f.objects.charge.amount = f.objects.charge.amount_captured = 22220;
  f.objects.charge.application_fee.amount = 12760;
  f.objects.charge.transfer.amount = 22220;
  f.objects.charge.balance_transaction.amount = 22220;
  f.objects.charge.balance_transaction.net = 21900;
  const r = { customer_id: "fixture-customer", provider_id: f.s.subjectId, driver_id: courier.s.subjectId,
    kind: "laundry", delivery_settlement_policy: "platform_courier_v1",
    pricing_snapshot: { customerPlatformFeeCents: 220 }, subtotal: "110.00", delivery_fee: "110.00",
    commission: "15.40", provider_earnings: "94.60", driver_earnings: "90.00" };
  f.setResource(r);
  const addCredits = () => {
    f.credit(); courier.credit(); f.docs.push(courier.docs.find(d => d.kind === "credit_note_draft")!);
    f.objects.refund.amount = 22220; f.objects.charge.amount_refunded = 22220;
    f.objects.charge.application_fee.amount_refunded = 12760;
    f.objects.charge.transfer.amount_reversed = 22220;
    f.objects.feeRefunds.data[0].amount = 12760; f.objects.reversal.amount = 22220;
  };
  return { f, courier, resource: r, addCredits };
}
const settlement = (f: Fixture) => f.issuances.filter(i => i.kind === "settlement").at(-1)!;
const paid = (f: Fixture) => f.issuances.filter(i => i.kind === "payment");
const clock = () => Date.parse("2026-10-24T00:00:00Z");

test("adapter: platform ride binds genuine capture without a destination charge or premature supplier settlement", async () => {
  const f = ride(); await f.run();
  assert.equal(f.issuances.length, 2);
  assert.equal(paid(f)[0].body.details.destinationCents, 9460);
  assert.equal(f.issuances[0].body.details.gstCents, 140);
  assert.equal(f.issuances[0].body.details.customerPlatformFeeInvoice.totalCents, 220);
  await f.run("charge.updated");
  assert.equal(settlement(f).body.details.outstandingSupplierCents, 9460);
  assert.equal(settlement(f).body.details.bankPayoutVerified, false);
});
test("adapter: signed ride transfer settles the saved obligation exactly once across replayed events", async () => {
  const f = ride(); transfer(f);
  await f.run("transfer.created");
  const original = f.issuances.map(i => i.id);
  await f.run("transfer.updated", "evt_other");
  assert.deepEqual(f.issuances.map(i => i.id), original);
  assert.equal(settlement(f).body.details.outstandingSupplierCents, 0);
  assert.equal(f.lines.filter(l => l.account === "supplier_payable" &&
    f.issuances.some(i => i.id === l.id && i.kind === "settlement")).reduce((n, l) => n + l.debitCents - l.creditCents, 0), 9460);
});
for (const [name, change] of [
  ["wrong recipient", (f: Fixture) => { f.objects.separateTransfer.destination = "acct_other"; }],
  ["wrong charge", (f: Fixture) => { f.objects.separateTransfer.source_transaction = "ch_other"; }],
  ["wrong transfer group", (f: Fixture) => { f.objects.separateTransfer.transfer_group = "other"; }],
  ["wrong mode", (f: Fixture) => { f.objects.separateTransfer.livemode = false; }],
  ["wrong payout amount", (f: Fixture) => { f.payouts[0].amount_cents--; }],
] as const) test(`adapter: ride refuses ${name}`, async () => {
  const f = ride(); transfer(f); change(f);
  await assert.rejects(f.run("transfer.created"));
  assert.equal(f.issuances.length, 0);
});
test("adapter: uncertain externally created ride transfer is not treated as unpaid", async () => {
  const f = ride(); await f.run();
  f.objects.transferList = { has_more: false, data: [{ destination: "acct_recipient", amount: 9460 }] };
  await assert.rejects(f.run("charge.updated"), /Unreconciled/);
  assert.equal(f.issuances.length, 2);
});
test("adapter: transfer reversal without customer refund restores payable instead of falsifying a refund", async () => {
  const f = ride(); transfer(f); await f.run("transfer.created");
  f.objects.separateTransfer.amount_reversed = 4730;
  await f.run("transfer.reversed", "evt_reversal");
  assert.equal(settlement(f).body.details.outstandingSupplierCents, 4730);
  assert.equal(f.issuances.filter(i => i.kind === "refund").length, 0);
  const restore = settlement(f).body.journal.find((l: any) => l.account === "supplier_payable");
  assert.equal(restore.creditCents, 4730);
});
test("adapter: ride refund before any transfer reduces liability without inventing cash recovery", async () => {
  const f = ride(); await f.run(); f.credit();
  f.objects.refund.transfer_reversal = null; f.objects.charge.amount_refunded = 11220;
  await f.run("refund.updated");
  const credit = f.issuances.find(i => i.kind === "credit_note")!;
  assert.equal(credit.body.evidence.verifiedStripeObjects.recovery, "unpaid_supplier_liability_reduced_not_cash_recovered");
  assert.equal(settlement(f).body.details.outstandingSupplierCents, 0);
  assert.equal(f.issuances.filter(i => i.kind === "refund").length, 1);
});
test("adapter: post-transfer ride refund requires source-linked reversal and restores journals once", async () => {
  const f = ride(); transfer(f); await f.run("transfer.created"); f.credit();
  f.objects.charge.amount_refunded = 11220; f.objects.separateTransfer.amount_reversed = 9460;
  f.objects.reversalList = { has_more: false, data: [{ id: "trr_separate", transfer: "tr_separate",
    source_refund: "re_fixture", amount: 9460, currency: "aud" }] };
  await f.run("refund.updated");
  const count = f.issuances.length;
  await f.run("refund.updated", "evt_retry");
  assert.equal(f.issuances.length, count);
  assert.equal(settlement(f).body.details.destinationCents, 0);
});
test("adapter: pending or unrelated reversal cannot discharge ride refund liability", async () => {
  const f = ride(); transfer(f); await f.run(); f.credit();
  f.objects.charge.amount_refunded = 11220;
  f.objects.reversalList = { has_more: false, data: [{ id: "trr_wrong", transfer: "tr_other",
    source_refund: "re_fixture", amount: 9460, currency: "aud" }] };
  await assert.rejects(f.run("refund.updated"), /recovery not proven/);
  assert.equal(f.issuances.length, 2);
});
test("adapter: split merchant/courier invoices balance one captured payment and charge customer fee once", async () => {
  const { f } = delivery(); await f.run();
  assert.equal(f.issuances.length, 4);
  assert.equal(paid(f).reduce((n, i) => n + i.body.details.amountCents, 0), 22220);
  assert.equal(f.issuances.filter(i => i.kind === "invoice" && i.body.details.customerPlatformFeeInvoice).length, 1);
  const courier = f.issuances.find(i => i.kind === "invoice" && i.body.subjectId.endsWith("-courier"))!;
  assert.equal(courier.body.details.exclusiveCents, 1818); assert.equal(courier.body.details.gstCents, 182);
});
test("adapter: deferred transfer without source_transaction uses exact existing payout/group/policy linkage", async () => {
  const { f, courier } = delivery(); transfer(f, courier.s);
  await f.run("transfer.created");
  assert.equal(f.issuances.filter(i => i.kind === "settlement").length, 2);
  assert.equal(settlement(f).body.details.destinationCents, 9000);
  assert.equal(settlement(f).body.details.processorFeeCents, 0);
  assert.equal(f.issuances.filter(i => i.kind === "settlement").reduce((n, i) => n + i.body.details.processorFeeCents, 0), 320);
});
test("adapter: missing split leg and duplicate customer-fee allocation fail before recording", async () => {
  const { f, courier } = delivery();
  f.docs.pop(); await assert.rejects(f.run(), /Incomplete/); assert.equal(f.issuances.length, 0);
  f.docs.push(courier.docs[0]); courier.s.stripeDraft.amount += 220;
  await assert.rejects(f.run(), /Incomplete/);
});
test("adapter: full deferred refund allocates actual root fee credit and both distinct reversals once", async () => {
  const { f, courier, addCredits } = delivery(); transfer(f, courier.s); await f.run("transfer.created");
  addCredits(); f.objects.separateTransfer.amount_reversed = 9000;
  f.objects.reversalList = { has_more: false, data: [{ id: "trr_courier", transfer: "tr_separate",
    metadata: { refund_id: "re_fixture" }, currency: "aud", amount: 9000 }] };
  await f.run("refund.updated");
  const count = f.issuances.length; await f.run("refund.updated", "evt_refund_replay");
  assert.equal(f.issuances.length, count);
  assert.equal(f.issuances.filter(i => i.kind === "refund").reduce((n, i) => n + i.body.details.amountCents, 0), 22220);
  assert.equal(f.issuances.filter(i => i.kind === "credit_note" && i.body.details.customerFeeAdjustmentNote).length, 1);
});
test("adapter: incomplete root refund allocation fails rather than guessing delivery refunds", async () => {
  const { f } = delivery(); await f.run(); f.credit(); f.objects.refund.amount = 22220;
  await assert.rejects(f.run("refund.updated"), /Incomplete/);
  assert.equal(f.issuances.length, 4);
});
test("adapter: merchant reserve fee mismatch cannot silently pay a courier", async () => {
  const { f } = delivery(); f.objects.charge.application_fee.amount--;
  await assert.rejects(f.run(), /reserve application fee mismatch/);
  assert.equal(f.issuances.length, 0);
});
test("adapter: new platform ride preparation reuses actual stored fare/commission/owner and never reprices", async () => {
  const f = ride(); f.prepare();
  const service = new StripeTaxAccounting({ pool: f.pool, affinity, authorise: async () => true,
    recipientEligible: async () => true, now: () => "2026-10-24T00:00:00Z" });
  await service.freezeInvoice("operator", "attempt", { subject: f.subject, proposal: f.s.proposal, authority: f.s.authority,
    taxEvidence: f.s.taxEvidence, noticeHash: null, recipientIdentity: "fixture-driver", platformAccountId: "acct_platform",
    lines: f.s.calculation.lines.map(l => ({ ...l, component: "ride_fare" })) });
  assert.equal(f.docs[0].payload.collection.kind, "platform_ride");
  assert.equal(f.docs[0].payload.collection.chargeDestination, null);
  assert.equal(f.docs[0].payload.stripeDraft.destinationNetCents, 9460);
});
test("adapter: immutable split quote checks reject GST earnings mismatch and legacy NULL snapshots", async () => {
  const { f, courier, resource } = delivery();
  f.pending.amount_cents = 22220;
  const c = await f.pool.connect();
  const facts = { subject: courier.subject, collection: "deferred_courier" as const };
  await prepareCollectionAllocation(c, f.pending, facts, courier.s.calculation, "acct_recipient");
  resource.driver_earnings = "88.00";
  await assert.rejects(prepareCollectionAllocation(c, f.pending, facts, courier.s.calculation, "acct_recipient"), /entitlement/);
  resource.pricing_snapshot = null;
  await assert.rejects(prepareCollectionAllocation(c, f.pending, facts, courier.s.calculation, "acct_recipient"), /versioned/);
});
test("adapter: LIVE preflight checks actual platform ride recipient without adding destination charges", async () => {
  const f = ride();
  const expected = { attemptId: "attempt", customerId: "fixture-customer", resourceId: "resource", resourceType: "ride",
    destination: null, recipientDestination: "acct_recipient", courierNetCents: 9460, amountCents: 11220,
    applicationFeeCents: 1760, supplierNetCents: 9460, customerFeeCents: 220 };
  await requireGenuineCheckoutAccounting(f.pool, expected, clock);
  await assert.rejects(requireGenuineCheckoutAccounting(f.pool, { ...expected, destination: "acct_recipient" }, clock));
});
test("adapter: LIVE preflight demands both accepted split invoices and frozen courier entitlement", async () => {
  const { f } = delivery();
  const expected = { attemptId: "attempt", customerId: "fixture-customer", resourceId: "resource", resourceType: "order",
    destination: "acct_recipient", amountCents: 22220, applicationFeeCents: 12760, supplierNetCents: 9460,
    customerFeeCents: 220, providerNetCents: 9460, courierNetCents: 9000, deferredDelivery: true };
  await requireGenuineCheckoutAccounting(f.pool, expected, clock);
  await assert.rejects(requireGenuineCheckoutAccounting(f.pool, { ...expected, courierNetCents: 8800 }, clock));
});
test("adapter: existing guarded webhook resolves paired docs and signed transfers without new execution route", async () => {
  const { f, courier } = delivery(); transfer(f, courier.s);
  const e = f.event("transfer.created");
  await reconcileStripeTaxWebhook(f.pool, e.raw, e.signature, "live", secret, f.read, () => "2026-10-24T00:00:00Z");
  assert.equal(f.issuances.length, 6);
});
test("adapter: TEST remains explicitly TEST and GST-free/nonregistered ride facts are not divided by 1.1", async () => {
  for (const treatment of ["gst_free", "not_registered"] as const) {
    const f = ride("test", treatment); await f.run();
    assert.equal(f.issuances[0].mode, "test"); assert.equal(f.s.calculation.exclusiveBaseCents, 11000);
    assert.equal(f.issuances[0].body.details.totalCents, 1694);
  }
});
test("adapter: ambiguous root and mode-mixed bundles are rejected", () => {
  const { f, courier } = delivery(); courier.s.paymentBinding!.mode = "test";
  assert.throws(() => assertCollectionBundle([f.s, courier.s]), /Incomplete/);
});
test("adapter: split roles cannot share one connected-account identity", () => {
  const { f, courier } = delivery(); courier.s.paymentBinding!.destinationAccountId = "acct_recipient";
  assert.throws(() => assertCollectionBundle([f.s, courier.s]), /Incomplete/);
});
test("adapter: deferred courier preparation freezes its own source and zero customer fee without touching the quote", async () => {
  const { f, courier } = delivery(); f.prepare(); f.pending.amount_cents = 22220;
  const service = new StripeTaxAccounting({ pool: f.pool, affinity, authorise: async () => true,
    recipientEligible: async () => true, now: () => "2026-10-24T00:00:00Z" });
  const facts = { subject: courier.subject, proposal: courier.s.proposal, authority: courier.s.authority,
    taxEvidence: courier.s.taxEvidence, noticeHash: null, recipientIdentity: "fixture-courier", platformAccountId: "acct_platform",
    collection: "deferred_courier" as const,
    lines: courier.s.calculation.lines.map(l => ({ ...l, component: "separate_delivery" as const })) };
  await service.freezeInvoice("operator", "attempt", facts);
  assert.equal(f.docs[0].payload.stripeDraft.amount, 11000);
  assert.equal(f.docs[0].payload.stripeDraft.applicationFeeAmount, 2000);
  assert.equal(f.docs[0].payload.paymentBinding.destinationAccountId, "acct_courier");
  assert.equal(f.docs[0].payload.collection.chargeDestination, "acct_recipient");
  assert.equal(f.pending.amount_cents, 22220); assert.equal(f.issuances.length, 0);
});
test("adapter: one actual Stripe refund persists separate unique parent-scoped credits", async () => {
  const { f, courier } = delivery();
  const service = new StripeTaxAccounting({ pool: f.pool, affinity, authorise: async () => true });
  for (const leg of [f, courier]) {
    const payload: any = leg.credit();
    const parent = leg.docs.find(d => d.kind === "invoice_draft")!;
    const original = leg.s;
    const source = `re_fixture:${parent.id}`;
    Object.assign(payload, { id: source, snapshotId: original.id, status: "DRAFT_NOT_ISSUED",
      invoiceReference: original.invoice.invoiceNumber, approvalRef: "fixture-owner-approved",
      cumulativeCommissionCents: original.calculation.commissionExclusiveCents,
      cumulativeGstCents: original.calculation.commissionGstCents,
      cumulativeCustomerFeeCents: leg === f ? 220 : 0,
      cumulativeLines: original.calculation.lines.map(l => ({ id: l.id, grossCents: l.grossCents,
        underlyingGstCents: l.underlyingGstCents })) });
    payload.stripeRefundProposal.execution = "FORBIDDEN";
    const placeholder = leg.docs.findIndex(d => d.kind === "credit_note_draft");
    leg.docs.splice(placeholder, 1);
    await service.freezeCredit("operator", { environment: "live", kind: "credit_note_draft", sourceId: source,
      subjectId: original.subjectId, parentDocumentId: parent.id, idempotencyKey: `credit:${parent.id}`,
      payload, journal: payload.journal });
  }
  const credits = f.docs.filter(d => d.kind === "credit_note_draft");
  assert.equal(credits.length, 2); assert.notEqual(credits[0].source_id, credits[1].source_id);
  assert.equal(credits[0].payload.stripeRefundId, credits[1].payload.stripeRefundId);
});
test("adapter: partial ride refund preserves customer fee and reconciles only actual supplier recovery", async () => {
  const f = ride(); transfer(f); await f.run("transfer.created");
  const p = f.credit();
  Object.assign(p, { customerRefundCents: 5500, commissionCredit: 700, commissionGstCredit: 70,
    stripeRefundProposal: { applicationFeeCreditCents: 770, supplierRecoveryCents: 4730 },
    journal: [{ account: "supplier_payable", debitCents: 5500, creditCents: 0 },
      { account: "customer_receivable", debitCents: 0, creditCents: 5500 },
      { account: "commission_revenue_ex_gst", debitCents: 700, creditCents: 0 },
      { account: "nabya_gst_payable", debitCents: 70, creditCents: 0 },
      { account: "supplier_payable", debitCents: 0, creditCents: 770 }] });
  f.objects.refund.amount = 5500; f.objects.charge.amount_refunded = 5500;
  f.objects.separateTransfer.amount_reversed = 4730;
  f.objects.reversalList = { has_more: false, data: [{ id: "trr_partial", source_refund: "re_fixture",
    transfer: "tr_separate", amount: 4730, currency: "aud" }] };
  await f.run("refund.updated");
  assert.equal(f.issuances.find(i => i.kind === "credit_note")!.body.details.customerFeeAdjustmentNote, null);
  assert.equal(settlement(f).body.details.destinationCents, 4730);
  assert.equal(settlement(f).body.details.applicationFeeCents, 990);
});

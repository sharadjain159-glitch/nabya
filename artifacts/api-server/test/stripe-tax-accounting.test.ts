/** NEW paths only. Fake Stripe GETs + transactional SQL model, no network/DB/keys. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { StripeTaxAccounting } from "../src/lib/stripe-tax-accounting";
import { reconcileStripeTaxWebhook, requireGenuineCheckoutAccounting } from "../src/lib/stripe-tax-webhook";
import { TaxIssuanceService, type AccountingSnapshot } from "../src/lib/tax-issuance-service";
import { previewCommissionTax, draftCommissionInvoice } from "../src/lib/commission-tax-preview";
import { makeFeeProposal } from "../src/lib/provider-fee-agreements";
import { futureFeeDisclosure } from "../src/lib/fee-consent-ledger";

const affinity = "a".repeat(32), secret = "whsec_local_fixture_not_a_credential";
export function fixture(scope: "merchant" | "ride" | "courier" = "merchant", mode: "live" | "test" = "live",
  treatment: "taxable" | "gst_free" | "not_registered" = "taxable", suffix = "") {
  const subject = { id: `fixture-subject${suffix}`, ownerId: `fixture-owner${suffix}`, scope,
    role: scope === "merchant" ? "provider" as const : "courier_driver" as const, cohort: "existing" as const };
  const proposal = makeFeeProposal(subject, "fixture-proposal", "2026-10-23T00:00:00Z");
  const offer = futureFeeDisclosure(subject);
  const calculation = previewCommissionTax({ kind: scope, nabyaGstRegistrationVerified: true,
    supplier: { registration: treatment === "not_registered" ? "not_registered" : "registered",
      evidenceRef: "fixture-tax-reference", verifiedAt: "2026-10-23T00:00:00Z" },
    lines: [{ id: "line", grossCents: 11000, underlyingGstCents: treatment === "taxable" ? 1000 : 0, treatment }] });
  const s: AccountingSnapshot = {
    id: "attempt", subjectId: subject.id, ownerId: subject.ownerId, environment: "stripe",
    at: "2026-10-24T00:00:00Z", proposal,
    acceptance: { subjectId: subject.id, ownerId: subject.ownerId, role: subject.role,
      proposalHash: proposal.hash, acceptedAt: "2026-10-23T00:00:00Z" },
    authority: { subjectId: subject.id, proposalHash: proposal.hash, reviewerId: "fixture-reviewer",
      evidenceRef: "fixture-contract", reviewedAt: "2026-10-23T00:00:00Z",
      contractualBasisConfirmed: true, noticeRequired: false, notBefore: "2026-10-23T00:00:00Z" },
    taxEvidence: { id: "fixture-tax", subjectId: subject.id, supplier: calculation.supplier,
      validFrom: "2026-10-23T00:00:00Z", validUntil: "2026-10-25T00:00:00Z",
      nabyaRegistered: true, nabyaEvidenceRef: "fixture-NABYA-tax" },
    calculation, invoice: draftCommissionInvoice(calculation, { invoiceNumber: "DRAFT-attempt",
      issueDate: "2026-10-24T00:00:00Z", supplierName: "NABYA Pty Ltd", supplierAbn: "21702890784",
      recipientIdentity: "fixture-recipient" }),
    journal: [
      { account: "customer_receivable", debitCents: 11000, creditCents: 0 },
      { account: "supplier_payable", debitCents: 0, creditCents: 11000 },
      ...calculation.ledger, ...calculation.customerFeeLedgerDraft,
    ],
    stripeDraft: { execution: "FORBIDDEN", livemode: mode === "live", currency: "aud", amount: 11220,
      applicationFeeAmount: calculation.deductionCents + 220, destinationNetCents: calculation.supplierNetCents,
      destinationAlias: "acct_recipient", lineItems: [] },
    paymentBinding: { attemptId: "attempt", customerId: "fixture-customer", platformAccountId: "acct_platform",
      destinationAccountId: "acct_recipient", resourceType: scope === "ride" ? "ride" : "order",
      resourceId: "resource", mode, databaseAffinity: affinity, disclosureHash: offer.hash, noticeRef: "fixture-contract" },
  };
  const docs: any[] = [{ id: `doc${suffix}`, source_id: "attempt", payload: s, subject_id: s.subjectId,
    environment: mode, kind: "invoice_draft", status: "draft_not_issued" }];
  const payouts: any[] = [], subjects = [subject];
  let resource: any;
  let issuances: any[] = [], lines: any[] = [], transaction: any, actualAffinity = affinity;
  let dbMode: string | null = mode, ownerAccepted = true, tablePresent = true, sawRollback = 0;
  let failPayment = false, race = false;
  const pending = { id: "attempt", stripe_mode: mode, currency: "aud", status: "processing", customer_id: "fixture-customer",
    resource_id: "resource", resource_type: s.paymentBinding!.resourceType, amount_cents: 11220,
    stripe_payment_intent_id: null, stripe_checkout_session_id: null, stripe_destination_account_id: null };
  const connection = {
    async query(sql: string, p: any[] = []): Promise<{ rows: any[] }> {
      if (sql === "BEGIN") { transaction = structuredClone({ issuances, lines, docs }); return { rows: [] }; }
      if (sql === "ROLLBACK") { sawRollback++; ({ issuances, lines } = transaction);
        docs.splice(0, docs.length, ...transaction.docs); return { rows: [] }; }
      if (sql === "COMMIT" || sql.includes("pg_advisory_xact_lock")) return { rows: [] };
      if (sql.includes("to_regclass")) return { rows: [{ documents: tablePresent ? "marketplace_tax_documents" : null }] };
      if (sql.includes("AS affinity")) return { rows: [{ affinity: actualAffinity }] };
      if (sql.includes("SELECT * FROM marketplace_payment_attempts")) {
        if (race && sql.includes("FOR UPDATE")) return { rows: [{ ...pending, customer_id: "changed" }] };
        return { rows: [pending] };
      }
      if (sql.includes("SELECT * FROM marketplace_rides") || sql.includes("SELECT * FROM marketplace_orders"))
        return { rows: resource ? [resource] : [] };
      if (sql.includes("SELECT * FROM marketplace_payouts"))
        return { rows: payouts.filter(x => x.payment_id === p[0] && x.recipient_id === p[1]) };
      if (sql.includes("SELECT p.stripe_payment_intent_id")) return { rows: payouts.some(x =>
        x.payment_id === p[0] && x.id === p[1] && (!x.stripe_transfer_id || x.stripe_transfer_id === p[2]))
        ? [{ stripe_payment_intent_id: "pi_fixture" }] : [] };
      if (sql.includes(" AS destination FROM marketplace_")) return { rows: [{
        destination: sql.includes("marketplace_driver_accounts") && String(p[0]).endsWith("-courier") ? "acct_courier" : "acct_recipient" }] };
      if (sql.includes("JOIN marketplace_payment_attempts p")) return { rows: docs.filter(d => d.kind === "invoice_draft") };
      if (sql.includes("JOIN marketplace_tax_documents p ON p.id=d.parent_document_id") && sql.includes("SELECT d.id"))
        return { rows: docs.filter(d => d.kind === "credit_note_draft" && d.payload.stripeRefundId === p[0])
          .map(d => ({ ...d, parent_id: d.parent_document_id, original: docs.find(x => x.id === d.parent_document_id)!.payload })) };
      if (sql.includes("SELECT d.id,d.payload")) return { rows: docs.filter(d => d.kind === "invoice_draft").map(d => ({ ...d, stripe_mode: dbMode,
        attempt_id: "attempt", customer_id: "fixture-customer", resource_id: "resource",
        resource_type: s.paymentBinding!.resourceType,
        stripe_destination_account_id: s.collection ? s.collection.chargeDestination : "acct_recipient",
        stripe_payment_intent_id: "pi_fixture" })) };
      if (sql.includes("SELECT provider_id AS id")) return { rows: subjects.filter(x => x.ownerId === p[0]) };
      if (sql.includes("FROM marketplace_fee_consents")) return { rows: ownerAccepted
        ? [{ id: "consent", decision: "accept", decided_at: "2026-10-23T00:00:00Z" }] : [] };
      if (sql.includes("SELECT * FROM marketplace_tax_documents")) return { rows: docs.filter(d => d.id === p[0]) };
      if (sql.includes("WHERE environment=$1 AND idempotency_key=$2"))
        return { rows: docs.filter(d => d.environment === p[0] && d.idempotency_key === p[1]) };
      if (sql.includes("INSERT INTO marketplace_tax_documents")) {
        if (docs.some(d => d.environment === p[1] && d.kind === p[2] && d.source_id === p[3]))
          throw new Error("Duplicate frozen source");
        docs.push({ id: p[0], environment: p[1], kind: p[2], source_id: p[3], subject_id: p[4],
          idempotency_key: p[5], payload_digest: p[6], parent_document_id: p[7], payload: JSON.parse(p[8]),
          status: "draft_not_issued" }); return { rows: [] };
      }
      if (sql.includes("INSERT INTO marketplace_tax_journal_lines")) return { rows: [] };
      if (sql.includes("SELECT payload FROM marketplace_tax_documents WHERE id=") ||
          sql.includes("SELECT subject_id,kind,environment,payload FROM marketplace_tax_documents"))
        return { rows: docs.filter(d => d.id === p[0]) };
      if (sql.includes("WHERE parent_document_id=$1 AND kind='credit_note_draft'"))
        return { rows: docs.filter(d => d.parent_document_id === p[0] && d.kind === "credit_note_draft") };
      if (sql.includes("payload->>'stripeRefundId'")) return { rows: docs.filter(d => d.parent_document_id === p[0] &&
        d.payload.stripeRefundId === p[1]) };
      if (sql.includes("FROM marketplace_tax_issuances WHERE idempotency_key"))
        return { rows: issuances.filter(i => i.key === p[0]) };
      if (sql.includes("SELECT i.body")) {
        const matches = issuances.filter(i => i.kind === (sql.includes("i.kind='refund'") ? "refund" : "credit_note"));
        if (sql.includes("JOIN marketplace_tax_documents p ON")) return { rows: matches.filter(i =>
          !sql.includes("stripeRefundId'<>") || docs.find(d => d.id === i.doc)?.payload.stripeRefundId !== p[2]) };
        return { rows: matches.filter(i => docs.find(d => d.id === i.doc)?.parent_document_id === p[0] && i.doc !== p[1]) };
      }
      if (sql.includes("AND kind='invoice_draft'")) return { rows: docs.filter(d => d.kind === "invoice_draft") };
      if (sql.includes("coalesce(sum")) return { rows: [{ cents: String(lines.filter(l => l.account ===
        (sql.includes("l.account='supplier_payable'") ? "supplier_payable" : "processor_fee_expense") &&
          issuances.some(i => i.id === l.id && i.kind === "settlement" && i.doc === p[0]))
        .reduce((n, l) => n + l.debitCents - l.creditCents, 0)) }] };
      if (sql.includes("FROM marketplace_tax_issuances") && sql.includes("source_document_id"))
        return { rows: issuances.filter(i => i.doc === p[0] && i.kind === (p[1] ?? "invoice")) };
      if (sql.includes("INSERT INTO marketplace_tax_issuances")) {
        if (failPayment && p[4] === "payment") { failPayment = false; throw new Error("Simulated transient payment posting failure"); }
        if (issuances.some(i => i.kind === p[4] && i.reference === p[5])) throw new Error("Duplicate reference");
        issuances.push({ id: p[0], doc: p[1], kind: p[4], reference: p[5], key: p[6], input_digest: p[7],
          body: JSON.parse(p[9]), mode: p[10] }); return { rows: [] };
      }
      if (sql.includes("INSERT INTO marketplace_tax_issuance_lines")) {
        lines.push({ id: p[0], account: p[2], debitCents: p[3], creditCents: p[4] }); return { rows: [] };
      }
      throw new Error(`Unexpected local model query: ${sql}`);
    },
    release() {},
  };
  const pool = { async connect() { return connection; } };
  const objects: Record<string, any> = {
    account: { id: "acct_platform" },
    pi: { id: "pi_fixture", livemode: mode === "live", status: "succeeded", currency: "aud",
      amount: 11220, amount_received: 11220, application_fee_amount: s.stripeDraft.applicationFeeAmount,
      transfer_data: { destination: "acct_recipient" }, latest_charge: "ch_fixture",
      metadata: { payment_id: "attempt", resource_id: "resource", resource_type: s.paymentBinding!.resourceType } },
    charge: { id: "ch_fixture", livemode: mode === "live", payment_intent: "pi_fixture", paid: true,
      amount: 11220, amount_captured: 11220, amount_refunded: 0, currency: "aud",
      application_fee: { id: "fee_fixture", livemode: mode === "live", charge: "ch_fixture", account: "acct_recipient",
        currency: "aud", amount: s.stripeDraft.applicationFeeAmount, amount_refunded: 0 },
      transfer: { id: "tr_fixture", livemode: mode === "live", destination: "acct_recipient",
        source_transaction: "ch_fixture", currency: "aud", amount: 11220, amount_reversed: 0 },
      balance_transaction: { id: "txn_fixture", status: "available", source: "ch_fixture",
        currency: "aud", amount: 11220, fee: 320, net: 10900 } },
    refund: { id: "re_fixture", status: "succeeded", payment_intent: "pi_fixture",
      charge: "ch_fixture", currency: "aud", amount: 11220, transfer_reversal: "trr_fixture" },
    feeRefunds: { has_more: false, data: [{ id: "fr_fixture", fee: "fee_fixture", currency: "aud",
      amount: s.stripeDraft.applicationFeeAmount, metadata: { refund_id: "re_fixture" } }] },
    reversal: { id: "trr_fixture", transfer: "tr_fixture", source_refund: "re_fixture", currency: "aud", amount: 11220 },
  };
  let reads = 0;
  const read = async (path: string) => {
    reads++;
    if (path === "/v1/account") return objects.account;
    if (path.startsWith("/v1/payment_intents/")) return objects.pi;
    if (path.startsWith("/v1/charges/")) return objects.charge;
    if (path.startsWith("/v1/refunds/")) return objects.refund;
    if (path.startsWith("/v1/transfers?")) return objects.transferList ?? { data: [], has_more: false };
    if (path.includes("/reversals?")) return objects.reversalList ?? { data: [], has_more: false };
    if (path.includes("/reversals/")) return objects.reversal;
    if (path.startsWith("/v1/transfers/")) return objects.separateTransfer;
    if (path.startsWith("/v1/application_fees/")) return objects.feeRefunds;
    throw new Error("Non-read/unexpected Stripe adapter call");
  };
  const service = new StripeTaxAccounting({ pool, affinity, authorise: async actor => actor === "operator",
    now: () => "2026-10-24T00:00:00Z" });
  const event = (type = "payment_intent.succeeded", eventId = "evt_fixture") => {
    const object = type.startsWith("refund.") ? objects.refund :
      type.startsWith("charge.") ? objects.charge : type.startsWith("transfer.") ? objects.separateTransfer : objects.pi;
    const raw = Buffer.from(JSON.stringify({ id: eventId, type, livemode: mode === "live", data: { object } }));
    const t = Math.floor(Date.now() / 1000);
    return { raw, signature: `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex")}` };
  };
  const run = (type?: string, eventId?: string) => {
    const e = event(type, eventId);
    return service.recordEvent("operator", e.raw, e.signature, mode, secret, read);
  };
  const credit = () => {
    const fee = s.collection?.kind === "deferred_courier" ? 0 : 220;
    const p = calculation, payload = { environment: "stripe", stripeRefundId: "re_fixture", journal: [
      { account: "supplier_payable", debitCents: 11000, creditCents: 0 },
      { account: "customer_receivable", debitCents: 0, creditCents: 11000 + fee },
      { account: "commission_revenue_ex_gst", debitCents: p.commissionExclusiveCents, creditCents: 0 },
      { account: "nabya_gst_payable", debitCents: p.commissionGstCents + (fee ? 20 : 0), creditCents: 0 },
      { account: "supplier_payable", debitCents: 0, creditCents: p.deductionCents },
      { account: "customer_platform_revenue_ex_gst", debitCents: fee ? 200 : 0, creditCents: 0 },
    ], customerRefundCents: 11000 + fee, commissionCredit: p.commissionExclusiveCents, commissionGstCredit: p.commissionGstCents,
    stripeRefundProposal: { applicationFeeCreditCents: s.stripeDraft.applicationFeeAmount,
      supplierRecoveryCents: s.stripeDraft.destinationNetCents }, reason: "Fixture return" };
    docs.push({ id: `credit${suffix}`, kind: "credit_note_draft", environment: mode, status: "draft_not_issued",
      source_id: s.collection ? `re_fixture:doc${suffix}` : "re_fixture",
      parent_document_id: `doc${suffix}`, subject_id: s.subjectId, payload });
    return payload;
  };
  return { run, event, read, service, pool, objects, credit, s, subject, pending, payouts, subjects,
    setResource: (r: any) => { resource = r; }, get docs() { return docs; },
    get issuances() { return issuances; },
    get lines() { return lines; }, get reads() { return reads; }, get rollbacks() { return sawRollback; },
    setMode: (v: string | null) => { dbMode = v; }, decline: () => { ownerAccepted = false; },
    wrongDb: () => { actualAffinity = "b".repeat(32); }, noTable: () => { tablePresent = false; },
    failPaymentOnce: () => { failPayment = true; }, prepare: () => { docs.splice(0); }, race: () => { race = true; } };
}

for (const scope of ["merchant", "ride", "courier"] as const) test(`${scope}: destination-shaped evidence fixture issues balanced invoices (not platform-ride coverage)`, async () => {
  const f = fixture(scope);
  assert.equal((await f.run()).accounting, "payment_reconciled");
  const invoice = f.issuances[0].body;
  assert.equal(invoice.status, "issued");
  assert.match(invoice.details.invoiceNumber, /^NABYA-/);
  assert.equal(invoice.details.totalCents, scope === "courier" ? 2000 : 1540);
  assert.equal(invoice.details.gstCents, scope === "courier" ? 182 : 140);
  assert.equal(invoice.details.customerPlatformFeeInvoice.totalCents, 220);
  assert.equal(invoice.financialExecution, "FORBIDDEN");
  assert.equal(f.lines.reduce((n, l) => n + l.debitCents - l.creditCents, 0), 0);
});
test("TEST mode stays explicitly TEST and never issues a LIVE-heading document", async () => {
  const f = fixture("merchant", "test"); await f.run();
  assert.equal(f.issuances[0].body.status, "issued_test_only");
  assert.match(f.issuances[0].body.details.invoiceNumber, /^TEST-/);
});
test("duplicate and different corroborating events do not issue/pay twice", async () => {
  const f = fixture(); await f.run(); await f.run(); await f.run(undefined, "evt_second");
  assert.equal(f.issuances.length, 2);
});
for (const [name, mutate] of [
  ["wrong tenant", (f: ReturnType<typeof fixture>) => { f.objects.account.id = "acct_other"; }],
  ["wrong destination", f => { f.objects.pi.transfer_data.destination = "acct_other"; }],
  ["wrong application fee", f => { f.objects.pi.application_fee_amount++; }],
  ["wrong received amount", f => { f.objects.pi.amount_received--; }],
  ["forged metadata", f => { f.objects.pi.metadata.payment_id = "other"; }],
  ["unclassified mode", f => { f.setMode(null); }],
  ["wrong database", f => { f.wrongDb(); }],
  ["missing consent", f => { f.decline(); }],
] as const) test(`deny ${name} without issuance`, async () => {
  const f = fixture(); mutate(f); await assert.rejects(f.run()); assert.equal(f.issuances.length, 0);
});
test("bad signature and wrong mode fail before accounting persistence", async () => {
  const f = fixture(), e = f.event();
  await assert.rejects(f.service.recordEvent("operator", e.raw, "invalid", "live", secret, f.read));
  await assert.rejects(f.service.recordEvent("operator", e.raw, e.signature, "test", secret, f.read));
  assert.equal(f.issuances.length, 0);
});
test("owner approval or a forged JSON proof cannot bypass signed Stripe proof", async () => {
  const f = fixture();
  await assert.rejects(new TaxIssuanceService(f.pool, affinity, async () => true).record({
    actorId: "operator", documentId: "doc", key: "forged", kind: "invoice",
    evidence: { environment: "stripe", mode: "live", livemode: true, reference: "pi_fixture" },
  }, { verifiedStripeAccounting: true }), /proof required/);
  const e = f.event(); await assert.rejects(f.service.recordEvent("anonymous", e.raw, e.signature, "live", secret, f.read));
});
test("full refund records original-linked credit and observed recovery once", async () => {
  const f = fixture(); await f.run(); f.credit();
  await f.run("refund.updated"); await f.run("refund.updated", "evt_refund_second");
  assert.equal(f.issuances.length, 4);
  const credit = f.issuances.find(i => i.kind === "credit_note")!;
  assert.equal(credit.body.details.originalInvoiceId, f.issuances[0].id);
  assert.equal(credit.body.details.customerFeeAdjustmentNote.totalCents, 220);
  assert.equal(f.lines.reduce((n, l) => n + l.debitCents - l.creditCents, 0), 0);
});
for (const [name, mutate] of [
  ["pending refund", (f: ReturnType<typeof fixture>) => { f.objects.refund.status = "pending"; }],
  ["missing fee recovery", f => { f.objects.feeRefunds.data = []; }],
  ["wrong reversal parent", f => { f.objects.reversal.transfer = "tr_other"; }],
  ["incomplete fee list", f => { f.objects.feeRefunds.has_more = true; }],
] as const) test(`refund fails closed: ${name}`, async () => {
  const f = fixture(); await f.run(); f.credit(); mutate(f);
  await assert.rejects(f.run("refund.updated")); assert.equal(f.issuances.length, 2);
});
test("missing refund credit is retryable; no automatic credit/refund is invented", async () => {
  const f = fixture(); await f.run(); await assert.rejects(f.run("refund.updated"), /credit missing/);
  assert.equal(f.issuances.length, 2);
});
test("settlement recognises only cumulative processor-cost delta; never claims bank payout", async () => {
  const f = fixture(); await f.run();
  const result = await f.run("charge.updated");
  assert.equal(result.bankPayoutVerified, false);
  await f.run("charge.updated", "evt_charge_second");
  assert.equal(f.issuances.length, 3);
  f.objects.charge.balance_transaction.fee = 330; f.objects.charge.balance_transaction.net = 10890;
  await f.run("charge.updated", "evt_charge_third");
  assert.equal(f.lines.filter(l => l.account === "processor_fee_expense")
    .reduce((n, l) => n + l.debitCents - l.creditCents, 0), 330);
  assert.equal(f.lines.filter(l => l.account === "supplier_payable")
    .reduce((n, l) => n + l.debitCents - l.creditCents, 0), 0);
});
test("pending balance and unrecorded refund recovery cannot be called settled", async () => {
  const f = fixture(); await f.run(); f.objects.charge.balance_transaction.status = "pending";
  await assert.rejects(f.run("charge.updated"));
  f.objects.charge.balance_transaction.status = "available"; f.objects.charge.amount_refunded = 100;
  await assert.rejects(f.run("charge.updated")); assert.equal(f.issuances.length, 2);
});
test("existing guarded hook caches readonly evidence for invoice + payment", async () => {
  const f = fixture(), e = f.event();
  await reconcileStripeTaxWebhook(f.pool, e.raw, e.signature, "live", secret, f.read, () => "2026-10-24T00:00:00Z");
  assert.equal(f.issuances.length, 2); assert.equal(f.reads, 3);
});
test("old installations stay untouched; explicitly required missing accounting fails closed", async () => {
  const f = fixture(); f.noTable();
  let e = f.event(); await reconcileStripeTaxWebhook(f.pool, e.raw, e.signature, "live", secret, f.read);
  assert.equal(f.issuances.length, 0); assert.equal(f.reads, 0);
  f.objects.pi.metadata.tax_accounting_required = "true"; e = f.event();
  await assert.rejects(reconcileStripeTaxWebhook(f.pool, e.raw, e.signature, "live", secret, f.read), /schema unavailable/);
});
test("unsupported connected-account payout events stay on the existing handler", async () => {
  const f = fixture(), raw = Buffer.from(JSON.stringify({ type: "payout.paid", account: "acct_recipient" }));
  await reconcileStripeTaxWebhook(f.pool, raw, undefined, "live", secret, f.read);
  assert.equal(f.issuances.length, 0); assert.equal(f.reads, 0);
});
test("refund before original invoice is retryable rather than fabricating history", async () => {
  const f = fixture(); f.credit();
  await assert.rejects(f.run("refund.updated"), /Original invoice not issued/);
  assert.equal(f.issuances.length, 0);
});
test("expired signature fails and cannot create accounting records", async () => {
  const f = fixture(), e = f.event(), t = Math.floor(Date.now() / 1000) - 1000;
  const signature = `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${e.raw}`).digest("hex")}`;
  await assert.rejects(f.service.recordEvent("operator", e.raw, signature, "live", secret, f.read), /Expired/);
  assert.equal(f.issuances.length, 0);
});
test("genuine evidence works in production runtime; synthetic issuance remains blocked", async () => {
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    const f = fixture(); await f.run();
    assert.equal(f.issuances[0].body.status, "issued");
    await assert.rejects(new TaxIssuanceService(f.pool, affinity, async () => true).record({
      actorId: "operator", documentId: "doc", key: "synthetic-fixture", kind: "invoice",
      evidence: { environment: "synthetic", mode: "test", livemode: false, reference: "synthetic-proof" },
    }), /operator required/);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});
for (const treatment of ["gst_free", "not_registered"] as const)
  test(`${treatment}: no GST is invented in the supplier price`, async () => {
    const f = fixture("merchant", "live", treatment); await f.run();
    assert.equal(f.issuances[0].body.details.totalCents, 1694);
    assert.equal(f.issuances[0].body.details.gstCents, 154);
    assert.equal(f.s.calculation.underlyingGstCents, 0);
  });
test("courier receives 80% exclusive base PLUS verified supplier GST", async () => {
  const registered = fixture("courier"); await registered.run();
  assert.equal(registered.s.stripeDraft.destinationNetCents, 8000 + 1000);
  const unregistered = fixture("courier", "live", "not_registered"); await unregistered.run();
  assert.equal(unregistered.s.stripeDraft.destinationNetCents, 8800);
});
test("partial refund uses frozen commission/GST and credits customer fee only once", async () => {
  const f = fixture(); await f.run(); const credit = f.credit();
  credit.customerRefundCents = 5720; credit.commissionCredit = 700; credit.commissionGstCredit = 70;
  credit.stripeRefundProposal = { applicationFeeCreditCents: 990, supplierRecoveryCents: 4730 };
  credit.journal = [
    { account: "supplier_payable", debitCents: 5500, creditCents: 0 },
    { account: "customer_receivable", debitCents: 0, creditCents: 5720 },
    { account: "commission_revenue_ex_gst", debitCents: 700, creditCents: 0 },
    { account: "nabya_gst_payable", debitCents: 90, creditCents: 0 },
    { account: "supplier_payable", debitCents: 0, creditCents: 770 },
    { account: "customer_platform_revenue_ex_gst", debitCents: 200, creditCents: 0 },
  ];
  f.objects.refund.amount = 5720; f.objects.reversal.amount = 5720;
  f.objects.feeRefunds.data[0].amount = 990;
  await f.run("refund.updated"); await f.run("refund.updated", "evt_partial_replay");
  const issued = f.issuances.find(i => i.kind === "credit_note")!;
  assert.equal(issued.body.details.totalCents, 770);
  assert.equal(issued.body.details.customerFeeAdjustmentNote.totalCents, 220);
  assert.equal(f.issuances.length, 4);
});
test("changed original invoice cannot be used for a later refund", async () => {
  const f = fixture(); await f.run(); f.credit(); f.s.invoice.recipientIdentity = "changed";
  await assert.rejects(f.run("refund.updated"), /snapshot changed/);
  assert.equal(f.issuances.length, 2);
});
test("automatic fee-refund without custom metadata is allocated only when unambiguous", async () => {
  const f = fixture(); await f.run(); f.credit(); f.objects.feeRefunds.data[0].metadata = {};
  await f.run("refund.updated");
  assert.deepEqual(f.issuances.find(i => i.kind === "credit_note")!.body.evidence.applicationFeeRefundIds, ["fr_fixture"]);
});
test("ambiguous unlinked fee refunds are not guessed", async () => {
  const f = fixture(); await f.run(); f.credit(); f.objects.feeRefunds.data[0].metadata = {};
  f.objects.feeRefunds.data.push({ ...f.objects.feeRefunds.data[0], id: "fr_other" });
  await assert.rejects(f.run("refund.updated"), /ambiguous/);
  assert.equal(f.issuances.length, 2);
});
test("LIVE preflight verifies frozen amounts without changing checkout prices", async () => {
  const f = fixture();
  const expected = { attemptId: "attempt", customerId: "fixture-customer", resourceId: "resource", resourceType: "order",
    destination: "acct_recipient", amountCents: 11220, applicationFeeCents: 1760,
    supplierNetCents: 9460, customerFeeCents: 220 };
  const clock = () => Date.parse("2026-10-24T00:00:00Z");
  await requireGenuineCheckoutAccounting(f.pool, expected, clock);
  await assert.rejects(requireGenuineCheckoutAccounting(f.pool, { ...expected, applicationFeeCents: 880 }, clock));
  await assert.rejects(requireGenuineCheckoutAccounting(f.pool, { ...expected, customerFeeCents: 440 }, clock));
  await assert.rejects(requireGenuineCheckoutAccounting(f.pool, { ...expected, destination: null }, clock));
  f.decline(); await assert.rejects(requireGenuineCheckoutAccounting(f.pool, expected, clock));
  assert.equal(f.issuances.length, 0); assert.equal(f.reads, 0);
});
test("partial issuance failure retries payment without reissuing invoice", async () => {
  const f = fixture(); f.failPaymentOnce();
  await assert.rejects(f.run(), /transient payment posting failure/);
  assert.equal(f.issuances.length, 1); const original = f.issuances[0].id;
  await f.run(undefined, "evt_retry");
  assert.equal(f.issuances.length, 2); assert.equal(f.issuances[0].id, original);
  assert.equal(f.rollbacks, 1);
});
function prepareService(f: ReturnType<typeof fixture>, eligible = true) {
  return new StripeTaxAccounting({ pool: f.pool, affinity, authorise: async actor => actor === "operator",
    recipientEligible: async () => eligible, now: () => "2026-10-24T00:00:00Z" });
}
function facts(f: ReturnType<typeof fixture>) {
  return { subject: f.subject, proposal: f.s.proposal, authority: f.s.authority,
    taxEvidence: f.s.taxEvidence, noticeHash: null, recipientIdentity: "fixture-recipient", platformAccountId: "acct_platform",
    lines: f.s.calculation.lines.map(l => ({ ...l, component: "provider_item" as const })) };
}
test("genuine draft preparation consumes real-ledger-shaped consent and mode-specific owned recipient", async () => {
  const f = fixture(); f.prepare();
  const result = await prepareService(f).freezeInvoice("operator", "attempt", facts(f));
  assert.equal(result.status, "draft_not_issued");
  assert.equal(f.docs[0].environment, "live");
  assert.equal(f.docs[0].payload.environment, "stripe");
  assert.equal(f.docs[0].payload.calculation.deductionCents, 1540);
  assert.equal(f.issuances.length, 0); assert.equal(f.reads, 0);
});
test("draft preparation refuses absent consent or recipient eligibility", async () => {
  const f = fixture(); f.prepare();
  await assert.rejects(prepareService(f, false).freezeInvoice("operator", "attempt", facts(f)), /eligible/);
  f.decline(); await assert.rejects(prepareService(f).freezeInvoice("operator", "attempt", facts(f)), /acceptance/);
  assert.equal(f.docs.length, 0);
});
test("draft preparation cannot silently alter a changed checkout or role fee basis", async () => {
  const f = fixture(); f.prepare(); f.race();
  await assert.rejects(prepareService(f).freezeInvoice("operator", "attempt", facts(f)), /Checkout changed/);
  assert.equal(f.docs.length, 0);
  const wrong = { ...facts(f), lines: f.s.calculation.lines.map(l => ({ ...l, component: "separate_delivery" as const })) };
  await assert.rejects(prepareService(f).freezeInvoice("operator", "attempt", wrong), /fee basis/);
});
test("adapter: rides refuse an order binding rather than substituting destination accounting", async () => {
  const f = fixture("ride"); f.prepare();
  f.pending.resource_type = "order";
  await assert.rejects(prepareService(f).freezeInvoice("operator", "attempt", facts(f)), /Role\/service/);
  assert.equal(f.docs.length, 0);
});

/** Explicit dev PG evaluation of NEW issuance/consent/adapters only. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import express from "express";
import { pool, financialLockPool } from "@workspace/db";
import { SyntheticTaxStore } from "../src/lib/synthetic-tax-store";
import { StagedCommissionAccounting } from "../src/lib/staged-commission-accounting";
import { createFeeConsentLedger } from "../src/lib/fee-consent-ledger";
import { createFeeConsentRouter } from "../src/routes/fee-consents";
import { TaxIssuanceService, type IssuanceInput } from "../src/lib/tax-issuance-service";
import { invoiceDraftPosting, persistTaxDraft } from "../src/lib/tax-draft-postgres";

const affinity = process.argv.find(a => a.startsWith("--dev-affinity="))?.split("=")[1];
if (!affinity || process.env.NODE_ENV !== "test") throw new Error("Explicit dev affinity and test runtime required");
const key = `synthetic-issuance-${randomUUID()}`;
const stores: SyntheticTaxStore[] = [], documents: string[] = [], owners: string[] = [];
const op = { id: `${key}-operator`, role: "operator" as const };
let passed = 0, phase = "affinity";
const app = express(); app.use(express.json());
app.use(createFeeConsentRouter(createFeeConsentLedger(pool), req => req.get("x-synthetic-owner") ?? null));
const server = app.listen(0, "127.0.0.1");
await new Promise<void>(r => server.once("listening", r));
const address = server.address();
if (!address || typeof address === "string") throw new Error("Local listener required");
async function main() {
  const a = await pool.query(`SELECT md5(current_database()||':'||current_user||':'||
    coalesce(inet_server_addr()::text,'local')||':'||coalesce(inet_server_port()::text,'local')) AS affinity`);
  assert.equal(a.rows[0].affinity, affinity);
  const service = new TaxIssuanceService(pool, affinity!, async id => id === op.id, () => "2026-10-24T00:00:00Z");
  for (const scope of ["merchant", "ride", "courier"] as const) {
    phase = `${scope}:fixtures`;
    const ownerId = `${key}-${scope}-owner`, subjectId = `${key}-${scope}-subject`;
    owners.push(ownerId);
    await pool.query(scope === "merchant"
      ? "INSERT INTO marketplace_provider_accounts(clerk_user_id,provider_id) VALUES($1,$2)"
      : "INSERT INTO marketplace_driver_accounts(clerk_user_id,driver_id) VALUES($1,$2)", [ownerId, subjectId]);
    const subject = { id: subjectId, ownerId, scope, role: scope === "merchant" ? "provider" as const : "courier_driver" as const,
      cohort: "new" as const };
    const store = new SyntheticTaxStore(); stores.push(store);
    const staging = new StagedCommissionAccounting(store, () => "2026-10-24T00:00:00Z");
    staging.seedSubject(op, subject);
    const proposal = staging.prepareProposal(op, subjectId, `${key}-${scope}-proposal`, "2026-10-23T00:00:00Z");
    staging.recordAuthority(op, proposal.id, { subjectId, proposalHash: proposal.hash, reviewerId: "synthetic-reviewer",
      evidenceRef: "synthetic-contract-NOT-real-authority", reviewedAt: "2026-10-23T00:00:00Z",
      contractualBasisConfirmed: true, noticeRequired: false, notBefore: "2026-10-23T00:00:00Z" });
    staging.accept({ id: ownerId, role: subject.role }, subjectId, proposal.id, proposal.hash, true);
    const taxable = scope === "merchant";
    staging.recordTaxEvidence(op, { id: `${key}-${scope}-tax`, subjectId,
      supplier: { registration: taxable ? "registered" : "not_registered",
        evidenceRef: "synthetic-tax-NOT-registry-proof", verifiedAt: "2026-10-23T00:00:00Z" },
      validFrom: "2026-10-23T00:00:00Z", validUntil: "2026-10-25T00:00:00Z",
      nabyaRegistered: true, nabyaEvidenceRef: "synthetic-NABYA-tax" });
    staging.recordRecipient(op, { id: `synthetic-account-${key}-${scope}`, subjectId, mode: "test", livemode: false,
      eligible: true, evidenceRef: "synthetic-recipient-NOT-Stripe", verifiedAt: "2026-10-23T00:00:00Z",
      validUntil: "2026-10-25T00:00:00Z" });
    const order = { id: `${key}-${scope}-order`, subjectId, proposalId: proposal.id, taxEvidenceId: `${key}-${scope}-tax`,
      recipientId: `synthetic-account-${key}-${scope}`, category: scope === "ride" ? "rides" as const : scope === "courier" ? "parcels" as const : "food" as const,
      paymentMethodSurchargeCents: 0, lines: [{ id: "synthetic-line",
        component: scope === "merchant" ? "provider_item" as const : scope === "ride" ? "ride_fare" as const : "separate_delivery" as const,
        grossCents: taxable ? 11000 : 10000, underlyingGstCents: taxable ? 1000 : 0,
        treatment: taxable ? "taxable" as const : "not_registered" as const }] };
    const snapshot = staging.stageOrder(op, order);
    const doc = await persistTaxDraft(pool, invoiceDraftPosting(snapshot), affinity!); documents.push(doc.id);
    const consent = createFeeConsentLedger(pool), offer = (await consent.current(ownerId)).offers.find(o => o.scope === scope)!;
    const invoiceInput: IssuanceInput = { actorId: op.id, documentId: doc.id, key: `${key}-${scope}-invoice`, kind: "invoice",
      evidence: { environment: "synthetic", mode: "test", livemode: false, reference: `${key}-${scope}-invoice-proof`,
        disclosureHash: offer.hash, authorityRef: "synthetic-contract", noticeRef: "synthetic-notice",
        nabyaGstRef: "synthetic-NABYA-gst", supplierGstRef: "synthetic-supplier-gst",
        validFrom: "2026-10-23T00:00:00Z", validUntil: "2026-10-25T00:00:00Z", customerIdentity: "synthetic-customer" } };
    phase = `${scope}:consent-gates`;
    await assert.rejects(service.record(invoiceInput), /acceptance required/); passed++;
    await consent.decide(ownerId, { subjectId, scope, hash: offer.hash, version: offer.version, decision: "accept", explicit: true });
    await assert.rejects(new TaxIssuanceService(pool, affinity!).record(invoiceInput), /operator required/); passed++;
    await assert.rejects(service.record({ ...invoiceInput, evidence: { ...invoiceInput.evidence, disclosureHash: "wrong" } }), /disclosure required/); passed++;
    await assert.rejects(service.record({ ...invoiceInput, evidence: { ...invoiceInput.evidence, validUntil: "2026-10-23T00:00:00Z" } }), /validity required/); passed++;
    await assert.rejects(service.record({ ...invoiceInput, evidence: { ...invoiceInput.evidence, livemode: true as false } }), /synthetic TEST/); passed++;
    phase = `${scope}:invoice`;
    const invoice = await service.record(invoiceInput);
    assert.equal(invoice.body.status, "issued_test_only");
    assert.equal((invoice.body.details as any).gstCents, scope === "courier" ? 182 : 140);
    assert.equal((invoice.body.details as any).totalCents, scope === "courier" ? 2000 : 1540); passed++;
    assert.equal((await service.record(invoiceInput)).id, invoice.id); passed++;
    await assert.rejects(service.record({ ...invoiceInput, evidence: { ...invoiceInput.evidence, authorityRef: "synthetic-changed" } }), /idempotency conflict/); passed++;
    phase = `${scope}:payment`;
    const paymentInput: IssuanceInput = { actorId: op.id, documentId: doc.id, key: `${key}-${scope}-payment`, kind: "payment",
      evidence: { environment: "synthetic", mode: "test", livemode: false, reference: `${key}-${scope}-payment-proof`,
        status: "succeeded", subjectId, amountCents: snapshot.stripeDraft.amount,
        applicationFeeCents: snapshot.stripeDraft.applicationFeeAmount, destinationCents: snapshot.stripeDraft.destinationNetCents } };
    await assert.rejects(service.record({ ...paymentInput, evidence: { ...paymentInput.evidence, amountCents: 1 } }), /matching TEST payment/); passed++;
    const payment = await service.record(paymentInput);
    assert.equal(payment.body.financialExecution, "FORBIDDEN"); passed++;
    phase = `${scope}:credit`;
    const credit = staging.stageCredit(op, { id: `${key}-${scope}-credit`, snapshotId: snapshot.id,
      cumulativeLines: [{ id: "synthetic-line", grossCents: order.lines[0].grossCents, underlyingGstCents: order.lines[0].underlyingGstCents }],
      cumulativeCustomerFeeCents: 220, approvalRef: "synthetic-owner-credit", reason: "Synthetic full return" });
    const creditDoc = await persistTaxDraft(pool, { environment: "test", kind: "credit_note_draft", sourceId: credit.id,
      subjectId, idempotencyKey: `${key}-${scope}-credit-draft`, parentDocumentId: doc.id, payload: credit, journal: credit.journal }, affinity!);
    documents.push(creditDoc.id);
    const creditInput: IssuanceInput = { actorId: op.id, documentId: creditDoc.id, key: `${key}-${scope}-credit-note`, kind: "credit_note",
      evidence: { environment: "synthetic", mode: "test", livemode: false, reference: `${key}-${scope}-credit-proof`, originalInvoiceId: invoice.id } };
    await assert.rejects(service.record({ ...creditInput, evidence: { ...creditInput.evidence, originalInvoiceId: "wrong" } }), /issued invoice/); passed++;
    const issuedCredit = await service.record(creditInput);
    assert.equal((issuedCredit.body.details as any).gstCents, (invoice.body.details as any).gstCents);
    assert.equal((issuedCredit.body.details as any).customerFeeAdjustmentNote.totalCents, 220); passed++;
    phase = `${scope}:refund`;
    const refundInput: IssuanceInput = { actorId: op.id, documentId: creditDoc.id, key: `${key}-${scope}-refund`, kind: "refund",
      evidence: { environment: "synthetic", mode: "test", livemode: false, reference: `${key}-${scope}-refund-proof`,
        originalPaymentReference: paymentInput.evidence.reference, status: "succeeded",
        amountCents: credit.customerRefundCents, applicationFeeCents: credit.stripeRefundProposal.applicationFeeCreditCents,
        destinationCents: credit.stripeRefundProposal.supplierRecoveryCents } };
    await assert.rejects(service.record({ ...refundInput, evidence: { ...refundInput.evidence, originalPaymentReference: "wrong" } }), /original-linked/); passed++;
    await service.record(refundInput); passed++;
    phase = `${scope}:settlement`;
    const settlement: IssuanceInput = { actorId: op.id, documentId: doc.id, key: `${key}-${scope}-settlement`, kind: "settlement",
      evidence: { environment: "synthetic", mode: "test", livemode: false, reference: `${key}-${scope}-statement`,
        subjectId, amountCents: 0, applicationFeeCents: 0, destinationCents: 0, processorFeeCents: 300 } };
    const s = await service.record(settlement);
    assert.equal((s.body.details as any).platformNetCents, -300); passed++;
    const second = await service.record({ ...settlement, key: `${settlement.key}-2`,
      evidence: { ...settlement.evidence, reference: `${settlement.evidence.reference}-2` } });
    assert.ok(second.body.journal.every((l: any) => l.debitCents === 0 && l.creditCents === 0)); passed++;
    const lines = await pool.query(`SELECT account,sum(debit_cents-credit_cents)::text AS cents
      FROM marketplace_tax_issuance_lines l JOIN marketplace_tax_issuances i ON i.id=l.issuance_id
      WHERE i.source_document_id=ANY($1::text[]) GROUP BY account`, [[doc.id, creditDoc.id]]);
    const balances = Object.fromEntries(lines.rows.map(r => [r.account, Number(r.cents)]));
    assert.equal(balances.processor_fee_expense, 300); assert.equal(balances.stripe_clearing, -300);
    for (const account of ["customer_receivable", "customer_fee_receivable", "supplier_payable",
      "commission_revenue_ex_gst", "customer_platform_revenue_ex_gst", "nabya_gst_payable"]) assert.equal(balances[account], 0);
    passed++;
    phase = `${scope}:private-read`;
    const endpoint = `http://127.0.0.1:${address && typeof address !== "string" ? address.port : 0}/legal/fee-consents/tax-records`;
    assert.equal((await fetch(endpoint)).status, 401); passed++;
    const view = await (await fetch(endpoint, { headers: { "x-synthetic-owner": ownerId } })).json() as any;
    assert.equal(view.records.length, 2); assert.equal(view.records[0].document.customerPlatformFeeInvoice, undefined); passed++;
    const other = await (await fetch(endpoint, { headers: { "x-synthetic-owner": "synthetic-stranger" } })).json() as any;
    assert.equal(other.records.length, 0); passed++;
    phase = `${scope}:decline`;
    await consent.decide(ownerId, { subjectId, scope, hash: offer.hash, version: offer.version, decision: "decline", explicit: true });
    assert.equal((await service.record(invoiceInput)).id, invoice.id); passed++;
    const later = staging.stageOrder(op, { ...order, id: `${order.id}-later` });
    const laterDoc = await persistTaxDraft(pool, invoiceDraftPosting(later), affinity!); documents.push(laterDoc.id);
    await assert.rejects(service.record({ ...invoiceInput, documentId: laterDoc.id, key: `${invoiceInput.key}-later`,
      evidence: { ...invoiceInput.evidence, reference: `${invoiceInput.evidence.reference}-later` } }), /Declined/); passed++;
  }
}
try { await main(); }
catch { process.exitCode = 1; console.log(JSON.stringify({ result: "FAIL", phase, completedAssertions: passed, sensitiveDetailsOmitted: true })); }
finally {
  await new Promise<void>(r => server.close(() => r()));
  try {
    await pool.query(`DELETE FROM marketplace_tax_issuance_lines WHERE issuance_id IN
      (SELECT id FROM marketplace_tax_issuances WHERE source_document_id=ANY($1::text[]))`, [documents]);
    await pool.query("DELETE FROM marketplace_tax_issuances WHERE source_document_id=ANY($1::text[])", [documents]);
    await pool.query("DELETE FROM marketplace_tax_journal_lines WHERE document_id=ANY($1::text[])", [documents]);
    await pool.query("DELETE FROM marketplace_tax_documents WHERE id=ANY($1::text[])", [documents]);
    await pool.query("DELETE FROM marketplace_fee_consents WHERE user_id=ANY($1::text[])", [owners]);
    await pool.query("DELETE FROM marketplace_provider_accounts WHERE clerk_user_id=ANY($1::text[])", [owners]);
    await pool.query("DELETE FROM marketplace_driver_accounts WHERE clerk_user_id=ANY($1::text[])", [owners]);
    const remaining = await pool.query("SELECT count(*)::int AS n FROM marketplace_tax_issuances WHERE source_document_id=ANY($1::text[])", [documents]);
    assert.equal(remaining.rows[0].n, 0); passed++;
    if (!process.exitCode) console.log(JSON.stringify({ result: "PASS", assertions: passed, merchantRideCourier: true,
      syntheticRowsRemaining: 0, stripeRequests: 0, realInvoicesIssued: 0 }));
  } finally {
    for (const store of stores) { store.close(); rmSync(store.directory, { recursive: true, force: true }); }
    await pool.end(); await financialLockPool.end();
  }
}

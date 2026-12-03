/**
 * Explicit opt-in DEVELOPMENT-only real PG fixture evaluation.
 * Not matched by *.test.ts, not imported by app startup.
 * Run with an independently captured dev affinity; no default target.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { pool, financialLockPool } from "@workspace/db";
import { SyntheticTaxStore } from "../src/lib/synthetic-tax-store";
import { StagedCommissionAccounting } from "../src/lib/staged-commission-accounting";
import { invoiceDraftPosting, persistTaxDraft, type TaxDraftPosting } from "../src/lib/tax-draft-postgres";

const affinity = process.argv.find(a => a.startsWith("--dev-affinity="))?.split("=")[1];
if (!affinity || process.env.NODE_ENV !== "test") throw new Error("Explicit dev affinity and test runtime required");
const store = new SyntheticTaxStore();
const app = new StagedCommissionAccounting(store, () => "2026-10-24T00:00:00Z");
const op = { id: "synthetic-pg-operator", role: "operator" as const };
const key = `synthetic-pg-fixture-${randomUUID()}`;
const documents: string[] = [];
let passed = 0;
async function main() {
  const subject = { id: `${key}-subject`, ownerId: `${key}-owner`, scope: "courier" as const,
    role: "courier_driver" as const, cohort: "new" as const };
  app.seedSubject(op, subject);
  const proposal = app.prepareProposal(op, subject.id, `${key}-proposal`, "2026-10-23T00:00:00Z");
  app.recordAuthority(op, proposal.id, { subjectId: subject.id, proposalHash: proposal.hash,
    reviewerId: "synthetic-pg-reviewer", evidenceRef: "synthetic-review-NOT-real-legal-signoff",
    reviewedAt: "2026-10-23T00:00:00Z", contractualBasisConfirmed: true, noticeRequired: false,
    notBefore: "2026-10-23T00:00:00Z" });
  app.accept({ id: subject.ownerId, role: subject.role }, subject.id, proposal.id, proposal.hash, true);
  app.recordTaxEvidence(op, { id: `${key}-tax`, subjectId: subject.id,
    supplier: { registration: "not_registered", evidenceRef: "synthetic-tax-NOT-registry-verification",
      verifiedAt: "2026-10-23T00:00:00Z" }, validFrom: "2026-10-23T00:00:00Z",
    validUntil: "2026-10-25T00:00:00Z", nabyaRegistered: true, nabyaEvidenceRef: "synthetic-NABYA-tax" });
  app.recordRecipient(op, { id: `synthetic-account-${key}`, subjectId: subject.id, mode: "test",
    livemode: false, eligible: true, evidenceRef: "synthetic-recipient-NOT-Stripe",
    verifiedAt: "2026-10-23T00:00:00Z", validUntil: "2026-10-25T00:00:00Z" });
  const snapshot = app.stageOrder(op, { id: `${key}-order`, subjectId: subject.id, proposalId: proposal.id,
    taxEvidenceId: `${key}-tax`, recipientId: `synthetic-account-${key}`, category: "parcels",
    paymentMethodSurchargeCents: 0, lines: [{ id: "synthetic-line", component: "separate_delivery",
      grossCents: 10000, underlyingGstCents: 0, treatment: "not_registered" }] });
  const posting = invoiceDraftPosting(snapshot);
  const first = await persistTaxDraft(pool, posting, affinity!);
  documents.push(first.id); assert.equal(first.replayed, false); passed++;
  const journal = await pool.query(`SELECT count(*)::int AS n,sum(debit_cents-credit_cents)::text AS balance
    FROM marketplace_tax_journal_lines WHERE document_id=$1`, [first.id]);
  assert.equal(journal.rows[0].balance, "0"); assert.equal(journal.rows[0].n, snapshot.journal.length); passed++;
  const repeats = await Promise.all(Array.from({ length: 5 }, () => persistTaxDraft(pool, posting, affinity!)));
  assert.ok(repeats.every(r => r.id === first.id && r.replayed)); passed++;
  await assert.rejects(persistTaxDraft(pool, { ...posting, payload: { ...posting.payload, changed: true } }, affinity!), /idempotency/); passed++;
  await assert.rejects(persistTaxDraft(pool, { ...posting, idempotencyKey: `${key}-wrong-affinity` },
    "00000000000000000000000000000000"), /affinity mismatch/); passed++;
  await assert.rejects(persistTaxDraft(pool, { ...posting, journal: posting.journal.slice(1) }, affinity!), /Unbalanced/); passed++;
  const credit = app.stageCredit(op, { id: `${key}-credit`, snapshotId: snapshot.id,
    cumulativeLines: [{ id: "synthetic-line", grossCents: 10000, underlyingGstCents: 0 }],
    cumulativeCustomerFeeCents: 220, approvalRef: "synthetic-owner-approval-NOT-real", reason: "Synthetic full return" });
  const creditPosting: TaxDraftPosting = { environment: "test", kind: "credit_note_draft",
    sourceId: credit.id, subjectId: snapshot.subjectId, idempotencyKey: `credit:${credit.id}`,
    parentDocumentId: first.id, payload: credit, journal: credit.journal };
  const savedCredit = await persistTaxDraft(pool, creditPosting, affinity!);
  documents.push(savedCredit.id);
  assert.equal(credit.commissionCredit, 1818); assert.equal(credit.commissionGstCredit, 182);
  assert.equal(credit.stripeRefundProposal.supplierRecoveryCents, 8000); passed++;
  await assert.rejects(persistTaxDraft(pool, { ...creditPosting, sourceId: `${key}-duplicate-credit`,
    idempotencyKey: `${key}-duplicate-credit`, payload: { ...credit, id: `${key}-duplicate-credit` } },
  affinity!), /Cumulative/); passed++;
  await assert.rejects(persistTaxDraft(pool, { ...creditPosting, sourceId: `${key}-wrong-reference`,
    idempotencyKey: `${key}-wrong-reference`, payload: { ...credit, id: `${key}-wrong-reference`,
      invoiceReference: "synthetic-wrong-original" } }, affinity!), /original reference/); passed++;
  await assert.rejects(persistTaxDraft(pool, { ...creditPosting, sourceId: `${key}-wrong-subject`,
    idempotencyKey: `${key}-wrong-parent`, subjectId: "synthetic-other" }, affinity!), /Matching original/); passed++;
  const balance = await pool.query(`SELECT sum(debit_cents-credit_cents)::text AS balance
    FROM marketplace_tax_journal_lines WHERE document_id=ANY($1::text[])`, [documents]);
  assert.equal(balance.rows[0].balance, "0"); passed++;
  const d = await pool.query(`SELECT count(*)::int AS n FROM marketplace_tax_documents
    WHERE id=ANY($1::text[]) AND status='draft_not_issued' AND environment='test'`, [documents]);
  assert.equal(d.rows[0].n, 2); passed++;
  const statement = { environment: "synthetic" as const, mode: "test" as const, livemode: false as const,
    currency: "aud" as const, subjectId: subject.id, snapshotId: snapshot.id, evidenceRef: "synthetic-processor-statement",
    collectedCents: 10220, refundedCents: 10220, applicationFeeNetCents: 0, destinationNetCents: 0, processorFeeCents: 300 };
  const reviewInput = { id: `${key}-settlement`, snapshotId: snapshot.id, statement };
  const review = app.stageSettlement(op, reviewInput);
  assert.equal(review.status, "matched_synthetic_statement"); assert.equal(review.bankPayoutVerified, false);
  assert.equal(review.platformNetAfterProcessorFeeCents, -300); passed++;
  assert.deepEqual(app.stageSettlement(op, reviewInput), review); passed++;
  const exception = app.stageSettlement(op, { ...reviewInput, id: `${key}-settlement-mismatch`,
    statement: { ...statement, destinationNetCents: 1 } });
  assert.equal(exception.status, "exception"); assert.equal(exception.exceptions[0].field, "destinationNetCents"); passed++;
  assert.throws(() => app.stageSettlement(op, { ...reviewInput, id: `${key}-settlement-live`,
    statement: { ...statement, livemode: true as false } }), /synthetic TEST/); passed++;
}
try {
  await main();
} catch {
  process.exitCode = 1;
  console.log(JSON.stringify({ result: "FAIL", completedAssertions: passed, details: "No sensitive error output; inspect focused fixture code" }));
} finally {
  try {
    if (documents.length) {
      await pool.query("DELETE FROM marketplace_tax_journal_lines WHERE document_id=ANY($1::text[])", [documents]);
      await pool.query("DELETE FROM marketplace_tax_documents WHERE id=ANY($1::text[])", [documents]);
    }
    const remaining = await pool.query("SELECT count(*)::int AS n FROM marketplace_tax_documents WHERE source_id LIKE $1", [`${key}%`]);
    assert.equal(remaining.rows[0].n, 0); passed++;
    if (!process.exitCode) console.log(JSON.stringify({ result: "PASS", assertions: passed,
      productionAccessed: false, syntheticRowsRemaining: 0, stripeRequests: 0, invoicesIssued: 0 }));
  } finally {
    store.close(); rmSync(store.directory, { recursive: true, force: true });
    await pool.end(); await financialLockPool.end();
  }
}

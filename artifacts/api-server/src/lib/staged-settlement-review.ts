import type { StagedCommissionAccounting, StagedSnapshot } from "./staged-commission-accounting";
type Credit = ReturnType<StagedCommissionAccounting["stageCredit"]>;
export interface SyntheticSettlementStatement {
  environment: "synthetic"; mode: "test"; livemode: false; currency: "aud";
  subjectId: string; snapshotId: string; evidenceRef: string;
  collectedCents: number; refundedCents: number; applicationFeeNetCents: number;
  destinationNetCents: number; processorFeeCents: number;
}
/** Accounting reconciliation only. Never creates a transfer, bank payout or refund. */
export function reviewSyntheticSettlement(snapshot: StagedSnapshot, credits: Credit[],
  statement: SyntheticSettlementStatement) {
  if (statement.environment !== "synthetic" || statement.mode !== "test" || statement.livemode !== false ||
      statement.currency !== "aud" || !statement.evidenceRef.startsWith("synthetic-") ||
      statement.subjectId !== snapshot.subjectId || statement.snapshotId !== snapshot.id ||
      snapshot.environment !== "synthetic" || snapshot.stripeDraft.execution !== "FORBIDDEN")
    throw new Error("Matching isolated synthetic TEST statement required");
  for (const value of [statement.collectedCents, statement.refundedCents, statement.applicationFeeNetCents,
    statement.destinationNetCents, statement.processorFeeCents]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Safe nonnegative statement cents required");
  }
  if (new Set(credits.map(c => c.id)).size !== credits.length ||
      credits.some(c => c.snapshotId !== snapshot.id || c.environment !== "synthetic" ||
        c.stripeRefundProposal.execution !== "FORBIDDEN")) throw new Error("Unique original-linked credits required");
  const sum = (key: "customerRefundCents" | "applicationFeeCreditCents" | "supplierRecoveryCents") => {
    const value = credits.reduce((n, c) => n + c.stripeRefundProposal[key], 0);
    if (!Number.isSafeInteger(value)) throw new Error("Unsafe settlement total");
    return value;
  };
  const expected = { collectedCents: snapshot.stripeDraft.amount, refundedCents: sum("customerRefundCents"),
    applicationFeeNetCents: snapshot.stripeDraft.applicationFeeAmount - sum("applicationFeeCreditCents"),
    destinationNetCents: snapshot.stripeDraft.destinationNetCents - sum("supplierRecoveryCents") };
  if (Object.values(expected).some(n => n < 0) ||
      expected.collectedCents - expected.refundedCents !== expected.applicationFeeNetCents + expected.destinationNetCents)
    throw new Error("Credit/allocation conservation failed");
  const exceptions = (Object.keys(expected) as (keyof typeof expected)[])
    .filter(key => expected[key] !== statement[key]).map(key => ({ field: key, expected: expected[key], observed: statement[key] }));
  return { environment: "synthetic", status: exceptions.length ? "exception" : "matched_synthetic_statement",
    snapshotId: snapshot.id, subjectId: snapshot.subjectId, expected, exceptions,
    processorFeeCents: statement.processorFeeCents,
    platformNetAfterProcessorFeeCents: expected.applicationFeeNetCents - statement.processorFeeCents,
    processorFeesAssumedRefunded: false, bankPayoutVerified: false, productionEvidence: false,
    financialExecution: "FORBIDDEN", statement };
}

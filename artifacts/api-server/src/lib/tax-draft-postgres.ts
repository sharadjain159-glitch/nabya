import { randomUUID } from "node:crypto";
import { digest } from "./provider-fee-agreements";
import type { StagedSnapshot } from "./staged-commission-accounting";
import type { AccountingSnapshot } from "./tax-issuance-service";

interface QueryConnection {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, any>[] }>;
  release(): void;
}
interface QueryPool { connect(): Promise<QueryConnection> }
type Journal = { account: string; debitCents: number; creditCents: number }[];
export interface TaxDraftPosting {
  environment: "development" | "test" | "live"; kind: "invoice_draft" | "credit_note_draft";
  sourceId: string; subjectId: string; idempotencyKey: string; parentDocumentId?: string;
  payload: Record<string, unknown>; journal: Journal;
}
export function invoiceDraftPosting(snapshot: StagedSnapshot): TaxDraftPosting {
  if (snapshot.environment !== "synthetic" || snapshot.invoice.status !== "DRAFT_NOT_ISSUED" ||
      snapshot.stripeDraft.execution !== "FORBIDDEN") throw new Error("Unexecuted synthetic draft required");
  return { environment: "test", kind: "invoice_draft", sourceId: snapshot.id,
    subjectId: snapshot.subjectId, idempotencyKey: `invoice:${snapshot.id}`,
    payload: snapshot as unknown as Record<string, unknown>, journal: snapshot.journal };
}
const accounts = new Set(["customer_receivable", "customer_fee_receivable", "supplier_payable",
  "commission_revenue_ex_gst", "customer_platform_revenue_ex_gst", "nabya_gst_payable"]);
function validate(posting: TaxDraftPosting, genuine = false) {
  if (!(genuine ? ["test", "live"] : ["development", "test"]).includes(posting.environment) ||
      !["invoice_draft", "credit_note_draft"].includes(posting.kind) ||
      (genuine ? !posting.sourceId.trim() || posting.sourceId.startsWith("synthetic-") || posting.subjectId.startsWith("synthetic-") :
        !posting.sourceId.startsWith("synthetic-") || !posting.subjectId.startsWith("synthetic-")) ||
      !posting.idempotencyKey.trim() || posting.payload.environment !== (genuine ? "stripe" : "synthetic") ||
      !posting.journal.length) throw new Error("Synthetic review draft only");
  let debit = 0n, credit = 0n;
  for (const row of posting.journal) {
    if (!accounts.has(row.account) || !Number.isSafeInteger(row.debitCents) || row.debitCents < 0 ||
        !Number.isSafeInteger(row.creditCents) || row.creditCents < 0 || (row.debitCents && row.creditCents))
      throw new Error("Invalid tax journal line");
    debit += BigInt(row.debitCents); credit += BigInt(row.creditCents);
  }
  if (debit !== credit) throw new Error("Unbalanced tax journal");
  if (posting.kind === "credit_note_draft" && !posting.parentDocumentId) throw new Error("Original invoice required");
  if (digest(posting.journal) !== digest(posting.payload.journal)) throw new Error("Journal differs from frozen draft");
  if (posting.kind === "invoice_draft") {
    const s = posting.payload as unknown as StagedSnapshot;
    if (s.id !== posting.sourceId || s.subjectId !== posting.subjectId ||
        s.invoice?.status !== "DRAFT_NOT_ISSUED" || s.stripeDraft?.execution !== "FORBIDDEN" ||
        s.invoice.totalCents !== s.calculation.deductionCents ||
        s.invoice.gstCents !== s.calculation.commissionGstCents ||
        s.calculation.commissionExclusiveCents + s.calculation.commissionGstCents !== s.calculation.deductionCents ||
        s.calculation.grossCents - s.calculation.deductionCents !== s.calculation.supplierNetCents)
      throw new Error("Frozen invoice accounting mismatch");
  }
}
/**
 * Actual PostgreSQL draft persistence, NOT a production posting/issuance service.
 * Caller supplies a dev/test pool and the independently captured dev DB affinity.
 * No default pool, credentials, startup DDL, UPDATE, DELETE or execution flags.
 */
export async function persistTaxDraft(pool: QueryPool, posting: TaxDraftPosting, expectedDevAffinity: string) {
  if (process.env.NODE_ENV === "production") throw new Error("Development database affinity required");
  return persist(pool, posting, expectedDevAffinity, false);
}
/** Internal accounting-only entry, never a public body-to-database route. */
export async function persistGenuineTaxDraft(pool: QueryPool, posting: TaxDraftPosting, affinity: string,
  authorise: () => Promise<boolean>, verifyBinding?: (c: QueryConnection) => Promise<void>) {
  if (!(await authorise())) throw new Error("Authorised genuine accounting operator required");
  if (posting.kind === "invoice_draft" && !verifyBinding) throw new Error("Transactional payment binding verifier required");
  return persist(pool, posting, affinity, true, verifyBinding);
}
async function persist(pool: QueryPool, posting: TaxDraftPosting, expectedDevAffinity: string, genuine: boolean,
  verifyBinding?: (c: QueryConnection) => Promise<void>) {
  if (!/^[a-f0-9]{32}$/.test(expectedDevAffinity))
    throw new Error("Development database affinity required");
  validate(posting, genuine);
  const payloadDigest = digest(posting);
  const connection = await pool.connect();
  try {
    await connection.query("BEGIN");
    const affinity = await connection.query(`SELECT md5(current_database() || ':' || current_user || ':' ||
      coalesce(inet_server_addr()::text,'local') || ':' || coalesce(inet_server_port()::text,'local')) AS affinity`);
    if (affinity.rows[0]?.affinity !== expectedDevAffinity) throw new Error("Database affinity mismatch");
    if (verifyBinding) await verifyBinding(connection);
    await connection.query("SELECT pg_advisory_xact_lock(hashtext($1))",
      [`tax-draft:${posting.environment}:${posting.idempotencyKey}`]);
    const previous = await connection.query(`SELECT id,payload_digest FROM marketplace_tax_documents
      WHERE environment=$1 AND idempotency_key=$2`, [posting.environment, posting.idempotencyKey]);
    if (previous.rows[0]) {
      if (previous.rows[0].payload_digest !== payloadDigest) throw new Error("Tax idempotency conflict");
      await connection.query("COMMIT"); return { id: previous.rows[0].id as string, replayed: true, status: "draft_not_issued" };
    }
    if (posting.parentDocumentId) {
      await connection.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`tax-credit:${posting.parentDocumentId}`]);
      const parent = await connection.query(`SELECT subject_id,kind,environment,payload FROM marketplace_tax_documents
        WHERE id=$1 FOR SHARE`, [posting.parentDocumentId]);
      const p = parent.rows[0];
      if (!p || p.subject_id !== posting.subjectId || p.kind !== "invoice_draft" || p.environment !== posting.environment)
        throw new Error("Matching original invoice required");
      const c = posting.payload as Record<string, any>;
      const original = p.payload as AccountingSnapshot;
      if (c.snapshotId !== original.id || c.invoiceReference !== original.invoice.invoiceNumber ||
          c.id !== posting.sourceId || c.status !== "DRAFT_NOT_ISSUED" ||
          c.stripeRefundProposal?.execution !== "FORBIDDEN") throw new Error("Credit original reference mismatch");
      const history = await connection.query(`SELECT payload FROM marketplace_tax_documents
        WHERE parent_document_id=$1 AND kind='credit_note_draft'`, [posting.parentDocumentId]);
      const gross = (credit: Record<string, any>) => {
        if (!Array.isArray(credit.cumulativeLines)) throw new Error("Cumulative credit lines required");
        return credit.cumulativeLines.reduce((n: number, l: any) => {
          if (!Number.isSafeInteger(l.grossCents) || l.grossCents < 0) throw new Error("Invalid cumulative credit");
          return n + l.grossCents;
        }, 0);
      };
      const prior = history.rows.map(r => r.payload as Record<string, any>)
        .sort((a, b) => gross(b) - gross(a) || b.cumulativeCustomerFeeCents - a.cumulativeCustomerFeeCents)[0];
      for (const [cumulative, delta, maximum] of [
        ["cumulativeCommissionCents", "commissionCredit", original.calculation.commissionExclusiveCents],
        ["cumulativeGstCents", "commissionGstCredit", original.calculation.commissionGstCents],
      ] as const) {
        if (!Number.isSafeInteger(c[cumulative]) || c[cumulative] < (prior?.[cumulative] ?? 0) ||
            c[cumulative] > maximum || c[delta] !== c[cumulative] - (prior?.[cumulative] ?? 0))
          throw new Error("Cumulative credit conflict");
      }
      const feeDelta = c.cumulativeCustomerFeeCents - (prior?.cumulativeCustomerFeeCents ?? 0);
      if (![0, original.collection?.kind === "deferred_courier" ? 0 : 220].includes(c.cumulativeCustomerFeeCents) || feeDelta < 0 ||
          gross(c) < (prior ? gross(prior) : 0) || gross(c) > original.calculation.grossCents ||
          c.customerRefundCents !== gross(c) - (prior ? gross(prior) : 0) + feeDelta)
        throw new Error("Cumulative customer credit conflict");
      if (genuine) {
        const lines = original.calculation.lines;
        if (c.cumulativeLines.length !== lines.length || new Set(c.cumulativeLines.map((l: any) => l.id)).size !== lines.length)
          throw new Error("Original unique return lines required");
        let exclusive = 0;
        for (const line of lines) {
          const returned = c.cumulativeLines.find((l: any) => l.id === line.id);
          const before = prior?.cumulativeLines.find((l: any) => l.id === line.id);
          if (!returned || !Number.isSafeInteger(returned.underlyingGstCents) ||
              returned.grossCents > line.grossCents || returned.underlyingGstCents < 0 ||
              returned.underlyingGstCents > line.underlyingGstCents || returned.underlyingGstCents > returned.grossCents ||
              returned.grossCents < (before?.grossCents ?? 0) ||
              returned.underlyingGstCents < (before?.underlyingGstCents ?? 0) ||
              returned.grossCents - returned.underlyingGstCents <
                (before ? before.grossCents - before.underlyingGstCents : 0) ||
              (returned.grossCents === line.grossCents && returned.underlyingGstCents !== line.underlyingGstCents))
            throw new Error("Invalid frozen per-line tax return");
          const returnedTax = Number((BigInt(returned.grossCents) * 2n + 11n) / 22n);
          if (line.treatment === "taxable" && Math.abs(returned.underlyingGstCents - returnedTax) > 1)
            throw new Error("Returned GST differs from original tax treatment");
          exclusive += returned.grossCents - returned.underlyingGstCents;
        }
        const ratio = (n: number) => Number((BigInt(n) * BigInt(exclusive) * 2n +
          BigInt(original.calculation.exclusiveBaseCents)) / (BigInt(original.calculation.exclusiveBaseCents) * 2n));
        const grossDelta = gross(c) - (prior ? gross(prior) : 0);
        if (c.cumulativeCommissionCents !== ratio(original.calculation.commissionExclusiveCents) ||
            c.cumulativeGstCents !== ratio(original.calculation.commissionGstCents) ||
            c.stripeRefundProposal?.applicationFeeCreditCents !== c.commissionCredit + c.commissionGstCredit + feeDelta ||
            c.stripeRefundProposal?.supplierRecoveryCents !== grossDelta - c.commissionCredit - c.commissionGstCredit)
          throw new Error("Frozen refund allocation mismatch");
        const expected = [
          { account: "supplier_payable", debitCents: grossDelta, creditCents: 0 },
          { account: "customer_receivable", debitCents: 0, creditCents: c.customerRefundCents },
          { account: "commission_revenue_ex_gst", debitCents: c.commissionCredit, creditCents: 0 },
          { account: "nabya_gst_payable", debitCents: c.commissionGstCredit + (feeDelta ? 20 : 0), creditCents: 0 },
          { account: "supplier_payable", debitCents: 0, creditCents: c.commissionCredit + c.commissionGstCredit },
          { account: "customer_platform_revenue_ex_gst", debitCents: feeDelta ? 200 : 0, creditCents: 0 },
        ];
        if (digest(c.journal) !== digest(expected)) throw new Error("Frozen credit journal mismatch");
      }
    }
    const id = `${genuine ? "stripe" : "synthetic"}-pg-tax-${randomUUID()}`;
    await connection.query(`INSERT INTO marketplace_tax_documents
      (id,environment,kind,status,source_id,subject_id,idempotency_key,payload_digest,parent_document_id,payload)
      VALUES ($1,$2,$3,'draft_not_issued',$4,$5,$6,$7,$8,$9::jsonb)`,
    [id, posting.environment, posting.kind, posting.sourceId, posting.subjectId, posting.idempotencyKey,
      payloadDigest, posting.parentDocumentId ?? null, JSON.stringify(posting.payload)]);
    for (const [index, row] of posting.journal.entries()) {
      await connection.query(`INSERT INTO marketplace_tax_journal_lines
        (document_id,line_number,account,debit_cents,credit_cents) VALUES ($1,$2,$3,$4,$5)`,
      [id, index, row.account, row.debitCents, row.creditCents]);
    }
    await connection.query("COMMIT");
    return { id, replayed: false, status: "draft_not_issued" };
  } catch (error) {
    await connection.query("ROLLBACK");
    throw error;
  } finally { connection.release(); }
}

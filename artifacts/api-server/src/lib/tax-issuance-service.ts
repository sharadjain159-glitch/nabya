import { randomUUID } from "node:crypto";
import { createFeeConsentLedger } from "./fee-consent-ledger";
import { digest } from "./provider-fee-agreements";
import type { StagedSnapshot } from "./staged-commission-accounting";
import { requireStripeTaxProof, stripeTaxProvenance, type StripeTaxProof } from "./stripe-tax-evidence";

type Journal = { account: string; debitCents: number; creditCents: number }[];
interface Connection {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
  release(): void;
}
interface Pool { connect(): Promise<Connection> }
export interface IssuanceInput {
  actorId: string; documentId: string; key: string; kind: "invoice" | "credit_note" | "payment" | "refund" | "settlement";
  /** Internal TEST evidence adapter only; never a public request body. */
  evidence: {
    environment: "synthetic" | "stripe"; mode: "test" | "live"; livemode: boolean; reference: string;
    eventId?: string; paymentAttemptId?: string;
    applicationFeeRefundIds?: string[];
    transferReversalIds?: string[];
    disclosureHash?: string; authorityRef?: string; noticeRef?: string; nabyaGstRef?: string; supplierGstRef?: string;
    validFrom?: string; validUntil?: string; originalInvoiceId?: string; originalPaymentReference?: string;
    status?: string; amountCents?: number; applicationFeeCents?: number; destinationCents?: number; customerIdentity?: string;
    subjectId?: string; processorFeeCents?: number;
    transferReference?: string;
  };
}
const allowedAccounts = new Set(["customer_receivable", "customer_fee_receivable", "supplier_payable",
  "commission_revenue_ex_gst", "customer_platform_revenue_ex_gst", "nabya_gst_payable",
  "stripe_clearing", "processor_fee_expense"]);
function validateJournal(journal: Journal) {
  let sum = 0n;
  for (const line of journal) {
    if (!allowedAccounts.has(line.account) || !Number.isSafeInteger(line.debitCents) ||
        !Number.isSafeInteger(line.creditCents) || line.debitCents < 0 || line.creditCents < 0 ||
        (line.debitCents > 0 && line.creditCents > 0)) throw new Error("Invalid issuance journal");
    sum += BigInt(line.debitCents) - BigInt(line.creditCents);
  }
  if (sum !== 0n) throw new Error("Unbalanced issuance journal");
}
export type AccountingSnapshot = Omit<StagedSnapshot, "environment" | "stripeDraft"> & {
  environment: "synthetic" | "stripe";
  stripeDraft: Omit<StagedSnapshot["stripeDraft"], "livemode"> & { livemode: boolean };
  paymentBinding?: { attemptId: string; customerId: string; platformAccountId: string;
    destinationAccountId: string; resourceId: string; resourceType: string; mode: "test" | "live";
    databaseAffinity: string; disclosureHash: string; noticeRef: string };
  collection?: {
    kind: "platform_ride" | "deferred_merchant" | "deferred_courier";
    rootAmountCents: number; rootApplicationFeeCents: number;
    chargeDestination: string | null; transferGroup: string;
  };
};
/** Observation/issuance only. No Stripe mutations or money executors. */
export class TaxIssuanceService {
  constructor(private pool: Pool, private affinity: string,
    private authorise: (actorId: string) => Promise<boolean> = async () => false,
    private now = () => new Date().toISOString()) {}

  async record(input: IssuanceInput, stripeProof?: StripeTaxProof) {
    input = structuredClone(input);
    const genuine = input.evidence.environment === "stripe";
    if (genuine) requireStripeTaxProof(stripeProof, input);
    if ((!genuine && process.env.NODE_ENV === "production") || !/^[a-f0-9]{32}$/.test(this.affinity) ||
        !(await this.authorise(input.actorId))) throw new Error("Authorised accounting operator required");
    const e = input.evidence;
    if (!genuine && (e.environment !== "synthetic" || e.mode !== "test" || e.livemode !== false ||
        !e.reference.startsWith("synthetic-") || !input.key.startsWith("synthetic-"))
      ) throw new Error("Isolated synthetic TEST evidence required");
    // Multiple signed events may corroborate the same immutable observation.
    // Preserve the first event in the body without making event ID a second invoice.
    const inputDigest = digest(genuine ? { ...input, evidence: { ...e, eventId: undefined } } : input);
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const a = await c.query(`SELECT md5(current_database()||':'||current_user||':'||
        coalesce(inet_server_addr()::text,'local')||':'||coalesce(inet_server_port()::text,'local')) AS affinity`);
      if (a.rows[0]?.affinity !== this.affinity) throw new Error("Database affinity mismatch");
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`tax-issuance:${input.documentId}`]);
      const prior = await c.query("SELECT id,input_digest,body FROM marketplace_tax_issuances WHERE idempotency_key=$1", [input.key]);
      if (prior.rows[0]) {
        if (prior.rows[0].input_digest !== inputDigest) throw new Error("Issuance idempotency conflict");
        await c.query("COMMIT"); return { id: prior.rows[0].id as string, replayed: true, body: prior.rows[0].body };
      }
      const document = (await c.query("SELECT * FROM marketplace_tax_documents WHERE id=$1 FOR SHARE", [input.documentId])).rows[0];
      if (!document || document.environment !== (genuine ? e.mode : "test") || document.status !== "draft_not_issued")
        throw new Error("Frozen TEST draft required");
      const snapshot: AccountingSnapshot = document.kind === "invoice_draft" ? document.payload :
        (await c.query("SELECT payload FROM marketplace_tax_documents WHERE id=$1", [document.parent_document_id])).rows[0]?.payload;
      if (!snapshot || snapshot.environment !== (genuine ? "stripe" : "synthetic") || snapshot.subjectId !== document.subject_id ||
          snapshot.stripeDraft.execution !== "FORBIDDEN") throw new Error("Matching frozen original required");
      if (genuine) {
        if (snapshot.stripeDraft.livemode !== e.livemode || snapshot.paymentBinding?.mode !== e.mode ||
            snapshot.paymentBinding?.attemptId !== e.paymentAttemptId)
          throw new Error("Frozen Stripe payment binding mismatch");
        // Consent and original authority were verified when freezing the binding;
        // never use a new schedule to reprice a paid historical document.
        requireStripeTaxProof(stripeProof, input, digest(snapshot));
      }
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))",
        [`tax-invoice-lifecycle:${document.kind === "invoice_draft" ? document.id : document.parent_document_id}`]);
      const at = this.now();
      const customerFee = snapshot.collection?.kind === "deferred_courier" ? 0 : 220;
      let journal: Journal = [];
      let details: Record<string, unknown> = {};
      const linked = async (kind: string, doc = input.documentId) =>
        (await c.query("SELECT id,reference,body FROM marketplace_tax_issuances WHERE source_document_id=$1 AND kind=$2",
          [doc, kind])).rows[0];
      if (genuine && input.kind !== "invoice") {
        const original = await linked("invoice",
          document.kind === "invoice_draft" ? document.id : document.parent_document_id);
        if (!original || original.body.details.originalDraftDigest !== digest(snapshot))
          throw new Error("Original issued invoice snapshot changed or missing");
      }
      if (genuine && input.kind === "credit_note") {
        const used = await c.query(`SELECT i.body FROM marketplace_tax_issuances i
          JOIN marketplace_tax_documents d ON d.id=i.source_document_id
          WHERE d.parent_document_id=$1 AND i.kind='credit_note' AND d.id<>$2`,
        [document.parent_document_id, document.id]);
        if (used.rows.some(r => (["applicationFeeRefundIds", "transferReversalIds"] as const)
          .some(key => (r.body.evidence[key] ?? []).some((id: string) => e[key]?.includes(id)))))
          throw new Error("Application-fee refund already allocated to another credit");
      }
      if (input.kind === "invoice") {
        if (document.kind !== "invoice_draft") throw new Error("Invoice draft required");
        const consent = await createFeeConsentLedger(c).requireAccepted(snapshot.ownerId, snapshot.subjectId,
          snapshot.proposal.scope, e.disclosureHash ?? "");
        for (const ref of [e.authorityRef, e.noticeRef, e.nabyaGstRef, e.supplierGstRef])
          if (!ref?.trim() || (genuine ? ref.startsWith("synthetic-") : !ref.startsWith("synthetic-")))
            throw new Error("Agreement, notice and tax evidence required");
        if (!Number.isFinite(Date.parse(e.validFrom ?? "")) || !Number.isFinite(Date.parse(e.validUntil ?? "")) ||
            Date.parse(e.validFrom!) > Date.parse(at) || Date.parse(e.validUntil!) < Date.parse(at))
          throw new Error("Current evidence validity required");
        const p = snapshot.calculation;
        // New schedule must match frozen commercial semantics, never reprice old drafts.
        if (snapshot.proposal.percent !== consent.disclosure.percent ||
            snapshot.proposal.commissionGst !== consent.disclosure.commissionGst ||
            snapshot.proposal.legalPackageDigest !== consent.disclosure.legalPackageDigest)
          throw new Error("Accepted schedule differs from frozen invoice");
        const identity = snapshot.invoice;
        if (!identity.supplierName.trim() || !/^\d{11}$/.test(identity.supplierAbn) || !identity.recipientIdentity.trim() ||
            !(genuine ? e.customerIdentity === snapshot.paymentBinding?.customerId :
              e.customerIdentity?.startsWith("synthetic-")))
          throw new Error("Complete tax invoice identity required");
        journal = snapshot.journal;
        const prefix = genuine && e.mode === "live" ? "NABYA" : "TEST";
        details = { heading: prefix === "NABYA" ? "TAX INVOICE" : "TAX INVOICE — TEST ONLY, NOT FOR REAL SUPPLIES", invoiceNumber: `${prefix}-${randomUUID()}`,
          supplierName: identity.supplierName, supplierAbn: identity.supplierAbn, recipientIdentity: identity.recipientIdentity,
          description: identity.description, quantity: 1, currency: "AUD",
          exclusiveCents: p.commissionExclusiveCents, gstCents: p.commissionGstCents, totalCents: p.deductionCents,
          pricingVersion: p.version, consentRecordId: consent.acceptance.id, consentDisclosureHash: consent.disclosure.hash,
          originalDraftDigest: digest(document.payload), accountingTreatment: "recognise_once_from_frozen_draft",
          customerFeeSeparateCents: customerFee,
          customerPlatformFeeInvoice: customerFee ? { invoiceNumber: `${prefix}-FEE-${randomUUID()}`, heading: prefix === "NABYA" ? "TAX INVOICE" : "TAX INVOICE — TEST ONLY",
            supplierName: identity.supplierName, supplierAbn: identity.supplierAbn, recipientIdentity: e.customerIdentity,
            description: "NABYA customer platform fee", quantity: 1, exclusiveCents: 200, gstCents: 20, totalCents: 220 } : null };
      } else if (input.kind === "credit_note") {
        if (document.kind !== "credit_note_draft") throw new Error("Credit draft required");
        const invoice = await linked("invoice", document.parent_document_id);
        if (!invoice || e.originalInvoiceId !== invoice.id) throw new Error("Original issued invoice required");
        journal = document.payload.journal;
        const feeCredit = document.payload.stripeRefundProposal.applicationFeeCreditCents -
          document.payload.commissionCredit - document.payload.commissionGstCredit;
        if (![0, customerFee].includes(feeCredit)) throw new Error("Invalid frozen customer fee credit");
        const prefix = genuine && e.mode === "live" ? "NABYA" : "TEST";
        details = { heading: prefix === "NABYA" ? "ADJUSTMENT NOTE" : "ADJUSTMENT NOTE — TEST ONLY", creditNoteNumber: `${prefix}-CREDIT-${randomUUID()}`,
          originalInvoiceId: invoice.id, originalInvoiceNumber: invoice.body.details.invoiceNumber,
          exclusiveCents: document.payload.commissionCredit, gstCents: document.payload.commissionGstCredit,
          totalCents: document.payload.commissionCredit + document.payload.commissionGstCredit,
          currency: "AUD", reason: document.payload.reason, originalDraftDigest: digest(document.payload),
          customerFeeAdjustmentNote: feeCredit ? { creditNoteNumber: `${prefix}-FEE-CREDIT-${randomUUID()}`,
            originalInvoiceNumber: invoice.body.details.customerPlatformFeeInvoice.invoiceNumber,
            recipientIdentity: invoice.body.details.customerPlatformFeeInvoice.recipientIdentity,
            exclusiveCents: 200, gstCents: 20, totalCents: 220 } : null };
      } else if (input.kind === "payment") {
        if (document.kind !== "invoice_draft" || !(await linked("invoice")) ||
            e.status !== "succeeded" || e.subjectId !== snapshot.subjectId ||
            e.amountCents !== snapshot.stripeDraft.amount || e.applicationFeeCents !== snapshot.stripeDraft.applicationFeeAmount ||
            e.destinationCents !== snapshot.stripeDraft.destinationNetCents) throw new Error("Verified matching TEST payment required");
        journal = [{ account: "stripe_clearing", debitCents: e.amountCents, creditCents: 0 },
          { account: "customer_receivable", debitCents: 0, creditCents: snapshot.calculation.grossCents },
          { account: "customer_fee_receivable", debitCents: 0, creditCents: customerFee }];
        details = { amountCents: e.amountCents, applicationFeeCents: e.applicationFeeCents,
          destinationCents: e.destinationCents, status: genuine ? "verified_stripe_payment" : "verified_synthetic_payment" };
      } else if (input.kind === "refund") {
        const payment = await linked("payment", document.parent_document_id);
        if (document.kind !== "credit_note_draft" || !(await linked("credit_note")) || !payment ||
            e.originalPaymentReference !== (snapshot.collection ? payment.body.evidence.originalPaymentReference : payment.reference) || e.status !== "succeeded" ||
            typeof e.amountCents !== "number" || !Number.isSafeInteger(e.amountCents) || e.amountCents < 0 ||
            e.amountCents !== document.payload.customerRefundCents ||
            e.applicationFeeCents !== document.payload.stripeRefundProposal.applicationFeeCreditCents ||
            e.destinationCents !== document.payload.stripeRefundProposal.supplierRecoveryCents)
          throw new Error("Verified original-linked TEST refund required");
        // Frozen credit journal credits customer_receivable for the FULL refund.
        // Reverse that exact bucket; do not use cumulative fee as a new delta.
        journal = [{ account: "customer_receivable", debitCents: e.amountCents, creditCents: 0 },
          { account: "stripe_clearing", debitCents: 0, creditCents: e.amountCents }];
        details = { amountCents: e.amountCents, paymentReference: payment.reference,
          applicationFeeCreditCents: e.applicationFeeCents, supplierRecoveryCents: e.destinationCents };
      } else if (input.kind === "settlement") {
        if (document.kind !== "invoice_draft" || !(await linked("payment")) ||
            !Number.isSafeInteger(e.processorFeeCents) || e.processorFeeCents! < 0 ||
            e.subjectId !== snapshot.subjectId) throw new Error("Matching TEST settlement evidence required");
        const refunds = await c.query(`SELECT i.body FROM marketplace_tax_issuances i JOIN marketplace_tax_documents d
          ON d.id=i.source_document_id WHERE d.parent_document_id=$1 AND i.kind='refund'`, [input.documentId]);
        const total = (key: string) => refunds.rows.reduce((n, r) => n + Number(r.body.details[key]), 0);
        const expected = { applicationFeeCents: snapshot.stripeDraft.applicationFeeAmount - total("applicationFeeCreditCents"),
          destinationCents: snapshot.stripeDraft.destinationNetCents - total("supplierRecoveryCents"),
          amountCents: snapshot.stripeDraft.amount - total("amountCents") };
        if (e.applicationFeeCents !== expected.applicationFeeCents ||
            (snapshot.collection ? !Number.isSafeInteger(e.destinationCents) || e.destinationCents! < 0 ||
              e.destinationCents! > expected.destinationCents : e.destinationCents !== expected.destinationCents) ||
            e.amountCents !== expected.amountCents || expected.amountCents !== expected.applicationFeeCents + expected.destinationCents)
          throw new Error("Settlement allocation mismatch");
        const recognised = await c.query(`SELECT coalesce(sum(l.debit_cents-l.credit_cents),0)::text AS cents
          FROM marketplace_tax_issuance_lines l JOIN marketplace_tax_issuances i ON i.id=l.issuance_id
          WHERE i.source_document_id=$1 AND i.kind='settlement' AND l.account='processor_fee_expense'`, [input.documentId]);
        const delta = e.processorFeeCents! - Number(recognised.rows[0].cents);
        // Cumulative observations recognise only the delta, never the same fee twice.
        journal = delta >= 0
          ? [{ account: "processor_fee_expense", debitCents: delta, creditCents: 0 },
            { account: "stripe_clearing", debitCents: 0, creditCents: delta }]
          : [{ account: "stripe_clearing", debitCents: -delta, creditCents: 0 },
            { account: "processor_fee_expense", debitCents: 0, creditCents: -delta }];
        if (genuine) {
          // A verified destination transfer settles the accrued supplier
          // liability. Refund reversals recognise only the changed net transfer.
          const recognisedSupplier = await c.query(`SELECT coalesce(sum(l.debit_cents-l.credit_cents),0)::text AS cents
            FROM marketplace_tax_issuance_lines l JOIN marketplace_tax_issuances i ON i.id=l.issuance_id
            WHERE i.source_document_id=$1 AND i.kind='settlement' AND l.account='supplier_payable'`, [input.documentId]);
          const supplierDelta = (snapshot.collection ? e.destinationCents! : expected.destinationCents) -
            Number(recognisedSupplier.rows[0].cents);
          journal.push(...(supplierDelta >= 0
            ? [{ account: "supplier_payable", debitCents: supplierDelta, creditCents: 0 },
              { account: "stripe_clearing", debitCents: 0, creditCents: supplierDelta }]
            : [{ account: "stripe_clearing", debitCents: -supplierDelta, creditCents: 0 },
              { account: "supplier_payable", debitCents: 0, creditCents: -supplierDelta }]));
        }
        details = { ...expected, processorFeeCents: e.processorFeeCents,
          ...(snapshot.collection ? { destinationCents: e.destinationCents,
            outstandingSupplierCents: expected.destinationCents - e.destinationCents!,
            settlementStatus: e.destinationCents === expected.destinationCents ? "reconciled" : "supplier_payable_outstanding",
            allocationNature: "frozen_accounting_share_not_a_new_stripe_application_fee" } : {}),
          platformNetCents: expected.applicationFeeCents - e.processorFeeCents!, bankPayoutVerified: false };
      } else throw new Error("Unsupported accounting operation");
      validateJournal(journal);
      const id = `${genuine ? "stripe" : "synthetic"}-issued-${randomUUID()}`;
      const body = { status: genuine && e.mode === "live" ? "issued" : "issued_test_only",
        mode: e.mode, livemode: e.livemode, at, kind: input.kind,
        sourceDocumentId: input.documentId, subjectId: snapshot.subjectId, ownerId: snapshot.ownerId,
        details, evidence: genuine ? { ...e, verifiedStripeObjects: stripeTaxProvenance(stripeProof!) } : e,
        journal, financialExecution: "FORBIDDEN" };
      await c.query(`INSERT INTO marketplace_tax_issuances
        (id,source_document_id,subject_id,owner_id,kind,mode,reference,idempotency_key,input_digest,body_digest,body)
        VALUES ($1,$2,$3,$4,$5,$11,$6,$7,$8,$9,$10::jsonb)`,
      [id, input.documentId, snapshot.subjectId, snapshot.ownerId, input.kind, e.reference, input.key,
        inputDigest, digest(body), JSON.stringify(body), e.mode]);
      for (const [i, line] of journal.entries())
        await c.query(`INSERT INTO marketplace_tax_issuance_lines
          (issuance_id,line_number,account,debit_cents,credit_cents) VALUES ($1,$2,$3,$4,$5)`,
        [id, i, line.account, line.debitCents, line.creditCents]);
      await c.query("COMMIT");
      return { id, replayed: false, body };
    } catch (error) { await c.query("ROLLBACK"); throw error; }
    finally { c.release(); }
  }
}

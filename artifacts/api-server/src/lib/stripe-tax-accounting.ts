import { TaxIssuanceService, type AccountingSnapshot, type IssuanceInput } from "./tax-issuance-service";
import { persistGenuineTaxDraft, type TaxDraftPosting } from "./tax-draft-postgres";
import { createFeeConsentLedger } from "./fee-consent-ledger";
import { digest, verifyFeeAuthority, type ProviderSubject, type FeeProposal, type FeeAuthority } from "./provider-fee-agreements";
import { previewCommissionTax, draftCommissionInvoice, type TaxLine } from "./commission-tax-preview";
import type { TaxEvidence } from "./staged-commission-accounting";
import { verifiedAccountingEvent, stripeTaxProof, type StripeAccountingReader } from "./stripe-tax-evidence";
import type { FinancialStripeMode } from "./stripe-verification";
import { assertCollectionBundle, collectionContext, collectionTransfer,
  collectionRefundRecovery, prepareCollectionAllocation } from "./stripe-tax-collections";

interface Connection {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  release(): void;
}
export interface AccountingPool { connect(): Promise<Connection> }
export interface GenuineInvoiceFacts {
  subject: ProviderSubject; proposal: FeeProposal; authority: FeeAuthority;
  taxEvidence: TaxEvidence; noticeHash: string | null;
  lines: (TaxLine & { component: "provider_item" | "ride_fare" | "separate_delivery" })[];
  recipientIdentity: string; platformAccountId: string;
  collection?: NonNullable<AccountingSnapshot["collection"]>["kind"];
}
export interface StripeAccountingDependencies {
  pool: AccountingPool; affinity: string;
  /** Server-owned authz and full owner/service/Connect readiness; defaults deny. */
  authorise?: (actor: string) => Promise<boolean>;
  recipientEligible?: (subject: ProviderSubject, mode: FinancialStripeMode, account: string) => Promise<boolean>;
  now?: () => string;
}
const supported = new Set(["payment_intent.succeeded", "checkout.session.completed",
  "checkout.session.async_payment_succeeded", "charge.succeeded", "charge.updated", "refund.created", "refund.updated",
  "transfer.created", "transfer.updated", "transfer.reversed"]);
const objectId = (o: any) => typeof o === "string" ? o : o?.id;

/** Accounting observations only; no default connection, credentials, worker or execution API. */
export class StripeTaxAccounting {
  private authorise: (actor: string) => Promise<boolean>;
  private now: () => string;
  constructor(private deps: StripeAccountingDependencies) {
    this.authorise = deps.authorise ?? (async () => false);
    this.now = deps.now ?? (() => new Date().toISOString());
  }
  /** Call from trusted pre-checkout preparation, before a genuine payment is made.
   * Never reconstruct/reprice an old paid quote or invent missing tax facts.
   */
  async freezeInvoice(actor: string, attemptId: string, facts: GenuineInvoiceFacts) {
    facts = structuredClone(facts);
    if (!(await this.authorise(actor))) throw new Error("Accounting operator required");
    const c = await this.deps.pool.connect();
    let snapshot: AccountingSnapshot;
    try {
      const attempt = (await c.query("SELECT * FROM marketplace_payment_attempts WHERE id=$1", [attemptId])).rows[0];
      if (!attempt || !["test", "live"].includes(attempt.stripe_mode) || attempt.currency !== "aud" ||
          !["created", "pending", "awaiting_payment", "processing"].includes(attempt.status) ||
          attempt.stripe_payment_intent_id || attempt.stripe_checkout_session_id)
        throw new Error("Explicit-mode unpaid pre-checkout attempt required");
      const subject = facts.subject;
      const component = subject.scope === "merchant" ? "provider_item" : subject.scope === "ride" ? "ride_fare" : "separate_delivery";
      if (facts.lines.some(l => l.component !== component) ||
          (subject.scope === "ride") !== (attempt.resource_type === "ride"))
        throw new Error("Role/service/delivery fee basis mismatch");
      const ownership = await c.query(`SELECT ${attempt.stripe_mode === "live"
        ? "stripe_live_account_id" : "stripe_account_id"} AS destination FROM ${subject.scope === "merchant"
        ? "marketplace_provider_accounts" : "marketplace_driver_accounts"}
        WHERE ${subject.scope === "merchant" ? "provider_id" : "driver_id"}=$1
        AND clerk_user_id=$2 AND status='active'`, [subject.id, subject.ownerId]);
      const destination = ownership.rows.length === 1 ? ownership.rows[0].destination : null;
      if (!/^acct_[A-Za-z0-9_]+$/.test(destination ?? "") ||
          !/^acct_[A-Za-z0-9_]+$/.test(facts.platformAccountId) ||
          (!facts.collection && subject.scope !== "ride" && attempt.stripe_destination_account_id &&
            attempt.stripe_destination_account_id !== destination) ||
          !await this.deps.recipientEligible?.(subject, attempt.stripe_mode, destination))
        throw new Error("Verified owned eligible connected recipient required");
      const consent = await createFeeConsentLedger(c).requireAccepted(subject.ownerId, subject.id,
        subject.scope, (await createFeeConsentLedger(c).current(subject.ownerId)).offers
          .find(o => o.subjectId === subject.id && o.scope === subject.scope)?.hash ?? "");
      const acceptance = { subjectId: subject.id, ownerId: subject.ownerId, role: subject.role,
        proposalHash: facts.proposal.hash, acceptedAt: new Date(consent.acceptance.decided_at).toISOString(),
        commissionGstTreatment: facts.proposal.commissionGst,
        ...(subject.scope === "courier" ? {} : { explicitPlusGst: true as const }) };
      if (consent.disclosure.percent !== facts.proposal.percent ||
          consent.disclosure.commissionGst !== facts.proposal.commissionGst ||
          consent.disclosure.legalPackageDigest !== facts.proposal.legalPackageDigest)
        throw new Error("Accepted fee terms mismatch");
      verifyFeeAuthority(subject, facts.proposal, facts.authority, acceptance, facts.noticeHash, this.now());
      const tax = facts.taxEvidence, at = Date.parse(this.now());
      if (tax.subjectId !== subject.id || !Number.isFinite(at) ||
          !Number.isFinite(Date.parse(tax.validFrom)) || !Number.isFinite(Date.parse(tax.validUntil)) ||
          Date.parse(tax.validFrom) > at || Date.parse(tax.validUntil) < at ||
          Date.parse(tax.supplier.verifiedAt) > at ||
          [facts.authority.evidenceRef, tax.nabyaEvidenceRef, tax.supplier.evidenceRef].some(r => !r?.trim() || r.startsWith("synthetic-")))
        throw new Error("Current genuine contractual and tax evidence required");
      const calculation = previewCommissionTax({ kind: subject.scope, supplier: tax.supplier,
        lines: facts.lines, nabyaGstRegistrationVerified: tax.nabyaRegistered });
      const collection = await prepareCollectionAllocation(c, attempt, facts, calculation, destination);
      const customerFee = collection?.kind === "deferred_courier" ? 0 : 220;
      if (calculation.grossCents <= 0 || (!collection && attempt.amount_cents !== calculation.grossCents + 220))
        throw new Error("Existing quote differs from GST accounting; never reprice it");
      snapshot = {
        id: collection?.kind === "deferred_courier" ? `${attempt.id}:courier:${subject.id}` : attempt.id,
        environment: "stripe", at: this.now(), subjectId: subject.id, ownerId: subject.ownerId,
        ...(collection ? { collection } : {}),
        proposal: facts.proposal, authority: facts.authority, acceptance, taxEvidence: tax, calculation,
        invoice: draftCommissionInvoice(calculation, { invoiceNumber: `DRAFT-${attempt.id}`, issueDate: this.now(),
          supplierName: "NABYA Pty Ltd", supplierAbn: "21702890784", recipientIdentity: facts.recipientIdentity }),
        journal: [
          { account: "customer_receivable", debitCents: calculation.grossCents, creditCents: 0 },
          { account: "supplier_payable", debitCents: 0, creditCents: calculation.grossCents },
          ...calculation.ledger, ...(customerFee ? calculation.customerFeeLedgerDraft : []),
        ],
        stripeDraft: { execution: "FORBIDDEN", livemode: attempt.stripe_mode === "live", currency: "aud",
          amount: calculation.grossCents + customerFee, applicationFeeAmount: calculation.deductionCents + customerFee,
          destinationNetCents: calculation.supplierNetCents, destinationAlias: destination,
          lineItems: [{ label: "Independent goods/service", amountCents: calculation.grossCents },
            ...(customerFee ? [{ label: "NABYA platform fee including GST", amountCents: customerFee }] : [])] },
        paymentBinding: { attemptId: attempt.id, customerId: attempt.customer_id,
          resourceId: attempt.resource_id, resourceType: attempt.resource_type, mode: attempt.stripe_mode,
          platformAccountId: facts.platformAccountId, destinationAccountId: destination,
          databaseAffinity: this.deps.affinity, disclosureHash: consent.disclosure.hash,
          noticeRef: facts.noticeHash ?? facts.authority.evidenceRef },
      };
    } finally { c.release(); }
    return persistGenuineTaxDraft(this.deps.pool, {
      environment: snapshot.paymentBinding!.mode, kind: "invoice_draft", sourceId: snapshot.id,
      subjectId: snapshot.subjectId, idempotencyKey: `stripe-invoice:${snapshot.paymentBinding!.mode}:${snapshot.id}`,
      payload: snapshot as unknown as Record<string, unknown>, journal: snapshot.journal,
    }, this.deps.affinity, () => this.authorise(actor), async connection => {
      const current = (await connection.query("SELECT * FROM marketplace_payment_attempts WHERE id=$1 FOR UPDATE", [attemptId])).rows[0];
      const b = snapshot.paymentBinding!;
      if (!current || current.stripe_payment_intent_id || current.stripe_checkout_session_id ||
          !["created", "pending", "awaiting_payment", "processing"].includes(current.status) ||
          current.stripe_mode !== b.mode || current.customer_id !== b.customerId ||
          (current.stripe_destination_account_id && current.stripe_destination_account_id !==
            (snapshot.collection ? snapshot.collection.chargeDestination : b.destinationAccountId)) ||
          current.resource_id !== b.resourceId || current.resource_type !== b.resourceType ||
          current.amount_cents !== (snapshot.collection?.rootAmountCents ?? snapshot.stripeDraft.amount))
        throw new Error("Checkout changed while freezing; do not overwrite");
      await createFeeConsentLedger(connection).requireAccepted(snapshot.ownerId, snapshot.subjectId,
        snapshot.proposal.scope, b.disclosureHash);
      if (snapshot.collection && digest(await prepareCollectionAllocation(connection, current, facts,
        snapshot.calculation, b.destinationAccountId)) !== digest(snapshot.collection))
        throw new Error("Frozen collection source changed");
    });
  }

  async freezeCredit(actor: string, posting: TaxDraftPosting) {
    if (posting.kind !== "credit_note_draft" || !/^re_[A-Za-z0-9_]+$/.test(String(posting.payload.stripeRefundId)) ||
        !posting.payload.approvalRef || !posting.payload.reason)
      throw new Error("Approved frozen original-linked Stripe credit required");
    if (!(await this.authorise(actor))) throw new Error("Accounting operator required");
    const c = await this.deps.pool.connect();
    try {
      const parent = (await c.query("SELECT payload FROM marketplace_tax_documents WHERE id=$1",
        [posting.parentDocumentId])).rows[0]?.payload as AccountingSnapshot | undefined;
      // Existing source uniqueness is retained. A split refund has one credit
      // per parent, while all legs retain the actual shared Stripe refund ID.
      const expectedSource = parent?.collection
        ? `${posting.payload.stripeRefundId}:${posting.parentDocumentId}` : posting.payload.stripeRefundId;
      if (posting.sourceId !== expectedSource) throw new Error("Scoped original refund source required");
    } finally { c.release(); }
    return persistGenuineTaxDraft(this.deps.pool, posting, this.deps.affinity, () => this.authorise(actor));
  }

  async recordEvent(actor: string, raw: Buffer, signature: string | undefined,
    mode: FinancialStripeMode, signingSecret: string, read: StripeAccountingReader,
    documentId?: string, settleOnly = false): Promise<any> {
    if (!(await this.authorise(actor))) throw new Error("Accounting operator required");
    const event = verifiedAccountingEvent(raw, signature, signingSecret, mode);
    if (!supported.has(event.type)) return { accounting: "not_applicable" };
    const o = event.data.object;
    let pi = event.type.startsWith("payment_intent.") ? o.id : objectId(o.payment_intent);
    const c = await this.deps.pool.connect();
    let row: any, credit: any, released = false;
    try {
      const affinity = (await c.query(`SELECT md5(current_database()||':'||current_user||':'||
        coalesce(inet_server_addr()::text,'local')||':'||coalesce(inet_server_port()::text,'local')) AS affinity`)).rows[0];
      if (affinity?.affinity !== this.deps.affinity) throw new Error("Database affinity mismatch");
      if (event.type.startsWith("transfer.")) {
        const attempts = (await c.query(`SELECT p.stripe_payment_intent_id FROM marketplace_payment_attempts p
          JOIN marketplace_payouts x ON x.payment_id=p.id WHERE p.id=$1 AND x.id=$2
          AND (x.stripe_transfer_id=$3 OR x.stripe_transfer_id IS NULL)`,
        [o.metadata?.payment_id, o.metadata?.payout_id, o.id])).rows;
        if (attempts.length !== 1) return { accounting: "no_genuine_binding", legacyUntouched: true };
        pi = attempts[0].stripe_payment_intent_id;
      }
      if (!/^pi_[A-Za-z0-9_]+$/.test(pi ?? "")) throw new Error("Bound PaymentIntent missing; retry after binding");
      row = (await c.query(`SELECT d.id,d.payload,d.payload_digest,p.stripe_mode,p.id AS attempt_id,
        p.customer_id,p.resource_id,p.resource_type,p.stripe_destination_account_id,p.stripe_payment_intent_id
        FROM marketplace_payment_attempts p JOIN marketplace_tax_documents d
        ON (d.source_id=p.id OR d.payload->'paymentBinding'->>'attemptId'=p.id)
        AND d.kind='invoice_draft' AND d.payload->>'environment'='stripe'
        WHERE p.stripe_payment_intent_id=$1 OR p.id=$2`, [pi, o.metadata?.payment_id ?? null])).rows;
      if (!row.length) return { accounting: "no_genuine_binding", legacyUntouched: true };
      assertCollectionBundle(row.map((r: any) => r.payload));
      if (!documentId && row.length > 1) {
        // Merchant first: reject unverifiable root recovery before issuing a
        // courier adjustment that would otherwise depend on it.
        row.sort((a: any, b: any) => (a.payload.collection.kind === "deferred_merchant" ? -1 : 1) -
          (b.payload.collection.kind === "deferred_merchant" ? -1 : 1));
        const ids: string[] = row.map((r: any) => r.id);
        c.release(); released = true;
        const results = [];
        for (const target of ids) results.push(await this.recordEvent(actor, raw, signature, mode, signingSecret, read, target));
        if (event.type.startsWith("refund.")) for (const target of ids)
          results.push(await this.recordEvent(actor, raw, signature, mode, signingSecret, read, target, true));
        return { accounting: "allocated_collection_reconciled", results, financialExecution: false };
      }
      if (documentId) row = row.filter((r: any) => r.id === documentId);
      if (row.length !== 1) throw new Error("Ambiguous Stripe tax binding");
      row = row[0];
      if (row.stripe_mode !== mode || row.payload.paymentBinding?.mode !== mode ||
          row.stripe_payment_intent_id !== pi ||
          row.payload.paymentBinding?.attemptId !== row.attempt_id ||
          row.payload.paymentBinding?.customerId !== row.customer_id ||
          row.payload.paymentBinding?.resourceId !== row.resource_id ||
          row.payload.paymentBinding?.resourceType !== row.resource_type ||
          (row.payload.collection ? row.payload.collection.chargeDestination :
            row.payload.paymentBinding?.destinationAccountId) !== row.stripe_destination_account_id)
        throw new Error("Stored attempt/mode/customer/recipient mismatch");
      if (event.type.startsWith("refund.") && !settleOnly) {
        const credits = (await c.query(`SELECT id,payload FROM marketplace_tax_documents
          WHERE parent_document_id=$1 AND kind='credit_note_draft' AND payload->>'stripeRefundId'=$2`,
        [row.id, o.id])).rows;
        if (credits.length !== 1) throw new Error("Approved exact refund credit missing; retry, never auto-refund");
        credit = credits[0];
      }
    } finally { if (!released) c.release(); }
    const s = row.payload as AccountingSnapshot, b = s.paymentBinding!;
    const base = { environment: "stripe" as const, mode, livemode: mode === "live", eventId: event.id,
      paymentAttemptId: b.attemptId, customerIdentity: b.customerId, subjectId: s.subjectId,
      disclosureHash: b.disclosureHash, status: "succeeded",
      authorityRef: s.authority.evidenceRef, noticeRef: b.noticeRef,
      nabyaGstRef: s.taxEvidence.nabyaEvidenceRef, supplierGstRef: s.taxEvidence.supplier.evidenceRef,
      validFrom: s.taxEvidence.validFrom, validUntil: s.taxEvidence.validUntil };
    const rootBase = s.collection ? { ...base, originalPaymentReference: pi } : base;
    const suffix = s.collection ? `:${row.id}` : "";
    let context: Awaited<ReturnType<typeof collectionContext>> | undefined;
    if (s.collection) context = await collectionContext(this.deps.pool, s,
      event.type.startsWith("refund.") ? o.id : undefined);
    const service = new TaxIssuanceService(this.deps.pool, this.deps.affinity, this.authorise, this.now);
    const record = async (input: IssuanceInput) => {
      const proof = await stripeTaxProof(input, s, event, read, event, context);
      return service.record(input, proof);
    };
    if (s.collection && settleOnly) {
      const intent = await read(`/v1/payment_intents/${pi}`);
      const charge = await read(`/v1/charges/${objectId(intent.latest_charge)}?expand[]=application_fee&expand[]=transfer&expand[]=balance_transaction`);
      const observed = await collectionTransfer(s, charge, read, context!, event);
      const own = context!.recordedRefunds.filter(r => r.body.subjectId === s.subjectId);
      const sum = (key: string) => own.reduce((n, r) => n + Number(r.body.details[key]), 0);
      const e = { ...rootBase, originalPaymentReference: pi, reference: `${pi}:collection:${row.id}`,
        amountCents: s.stripeDraft.amount - sum("amountCents"),
        applicationFeeCents: s.stripeDraft.applicationFeeAmount - sum("applicationFeeCreditCents"),
        destinationCents: observed.net, processorFeeCents: s.collection.kind === "deferred_courier" ? 0 : charge.balance_transaction?.fee,
        transferReference: observed.transfer?.id };
      e.reference += `:${digest({ ...e, eventId: undefined }).slice(0, 32)}`;
      return record({ actorId: actor, documentId: row.id, kind: "settlement",
        key: `${mode}:collection-settlement:${pi}:${row.id}:${digest({ ...e, eventId: undefined }).slice(0, 32)}`, evidence: e });
    }
    if (credit) {
      const parent = await this.deps.pool.connect();
      let invoice: any;
      try { invoice = (await parent.query(`SELECT id FROM marketplace_tax_issuances
        WHERE source_document_id=$1 AND kind='invoice'`, [row.id])).rows[0]; }
      finally { parent.release(); }
      if (!invoice) throw new Error("Original invoice not issued; retry original payment first");
      const charge = await read(`/v1/charges/${objectId((await read(`/v1/payment_intents/${pi}`)).latest_charge)}?expand[]=application_fee&expand[]=transfer&expand[]=balance_transaction`);
      let recovery: { applicationFeeRefundIds: string[]; transferReversalIds?: string[] };
      if (s.collection) recovery = await collectionRefundRecovery(s, charge, event, read, context!);
      else {
      const feeList = await read(`/v1/application_fees/${charge.application_fee?.id}/refunds?limit=100`);
      if (!Array.isArray(feeList.data) || feeList.has_more !== false)
        throw new Error("Complete fee refund allocation evidence required");
      const previous = await this.deps.pool.connect();
      let used: string[];
      try {
        const recorded = await previous.query(`SELECT i.body FROM marketplace_tax_issuances i
          JOIN marketplace_tax_documents d ON d.id=i.source_document_id
          WHERE d.parent_document_id=$1 AND i.kind='credit_note' AND d.id<>$2`, [row.id, credit.id]);
        used = recorded.rows.flatMap(r => r.body.evidence.applicationFeeRefundIds ?? []);
      } finally { previous.release(); }
      const expectedFeeCredit = credit.payload.stripeRefundProposal.applicationFeeCreditCents;
      let selected = feeList.data.filter((r: any) => !used.includes(r.id) && r.metadata?.refund_id === o.id);
      if (!selected.length && expectedFeeCredit > 0) {
        // Stripe automatic application-fee refunds need not contain custom
        // metadata. Allocate only one unambiguous, unused exact-amount credit.
        selected = feeList.data.filter((r: any) => !used.includes(r.id) && !r.metadata?.refund_id &&
          r.amount === expectedFeeCredit);
        if (selected.length !== 1) throw new Error("Fee credit attribution ambiguous; explicit evidence required");
      }
      recovery = { applicationFeeRefundIds: selected.map((r: any) => r.id).sort() };
      }
      const e = { ...rootBase, reference: `${o.id}${suffix}`, originalPaymentReference: pi, originalInvoiceId: invoice.id,
        amountCents: credit.payload.customerRefundCents,
        ...recovery,
        applicationFeeCents: credit.payload.stripeRefundProposal.applicationFeeCreditCents,
        destinationCents: credit.payload.stripeRefundProposal.supplierRecoveryCents };
      await record({ actorId: actor, documentId: credit.id, kind: "credit_note",
        key: `${mode}:credit:${o.id}${suffix}`, evidence: { ...e, reference: `${o.id}:credit${suffix}` } });
      await record({ actorId: actor, documentId: credit.id, kind: "refund", key: `${mode}:refund:${o.id}${suffix}`, evidence: e });
      if (s.collection && !documentId)
        return this.recordEvent(actor, raw, signature, mode, signingSecret, read, row.id, true);
      return { accounting: "refund_reconciled", financialExecution: false };
    }
    if (event.type === "charge.updated" && !s.collection) {
      const charge = await read(`/v1/charges/${o.id}?expand[]=application_fee&expand[]=transfer&expand[]=balance_transaction`);
      const fee = charge.application_fee, transfer = charge.transfer, balance = charge.balance_transaction;
      const e = { ...base, reference: `${pi}:${balance?.id}:${balance?.fee}:${charge.amount_refunded}:${fee?.amount_refunded}:${transfer?.amount_reversed}`,
        originalPaymentReference: pi, amountCents: charge.amount - charge.amount_refunded,
        applicationFeeCents: fee?.amount - fee?.amount_refunded,
        destinationCents: transfer?.amount - transfer?.amount_reversed - (fee?.amount - fee?.amount_refunded),
        processorFeeCents: balance?.fee };
      await record({ actorId: actor, documentId: row.id, kind: "settlement",
        key: `${mode}:settlement:${pi}:${digest({ ...e, eventId: undefined }).slice(0, 32)}`, evidence: e });
      return { accounting: "settlement_reconciled", bankPayoutVerified: false, financialExecution: false };
    }
    const e = { ...rootBase, amountCents: s.stripeDraft.amount,
      applicationFeeCents: s.stripeDraft.applicationFeeAmount, destinationCents: s.stripeDraft.destinationNetCents };
    await record({ actorId: actor, documentId: row.id, kind: "invoice", key: `${mode}:invoice:${pi}${suffix}`,
      evidence: { ...e, reference: `${pi}:invoice${suffix}` } });
    await record({ actorId: actor, documentId: row.id, kind: "payment", key: `${mode}:payment:${pi}${suffix}`,
      evidence: { ...e, reference: `${pi}${suffix}` } });
    if (s.collection && (event.type.startsWith("transfer.") || event.type === "charge.updated"))
      return this.recordEvent(actor, raw, signature, mode, signingSecret, read, row.id, true);
    return { accounting: "payment_reconciled", financialExecution: false };
  }
}

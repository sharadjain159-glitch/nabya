/** Existing platform-charge / deferred-transfer accounting ONLY. No mutations. */
import type { AccountingSnapshot, IssuanceInput } from "./tax-issuance-service";
import type { AccountingPool } from "./stripe-tax-accounting";
import type { StripeAccountingReader } from "./stripe-tax-evidence";

const id = (v: any) => typeof v === "string" ? v : v?.id;
const money = (v: any): number => {
  if (!Number.isSafeInteger(v) || v < 0) throw new Error("Invalid collection evidence cents");
  return v;
};
export const allocatedCustomerFee = (s: AccountingSnapshot) => s.collection?.kind === "deferred_courier" ? 0 : 220;
export function assertCollectionBundle(snapshots: AccountingSnapshot[]) {
  if (!snapshots.some(s => s.collection)) {
    if (snapshots.length !== 1) throw new Error("Ambiguous frozen tax binding");
    return;
  }
  const first = snapshots[0], root = first.collection!, b = first.paymentBinding!;
  const kinds = snapshots.map(s => s.collection?.kind).sort().join(",");
  if (!(kinds === "platform_ride" || kinds === "deferred_courier,deferred_merchant") ||
      new Set(snapshots.map(s => s.subjectId)).size !== snapshots.length ||
      new Set(snapshots.map(s => s.paymentBinding?.destinationAccountId)).size !== snapshots.length ||
      snapshots.some(s => !s.collection || (["rootAmountCents", "rootApplicationFeeCents", "chargeDestination", "transferGroup"] as const)
        .some(key => s.collection![key] !== root[key]) || s.paymentBinding?.attemptId !== b.attemptId ||
        s.paymentBinding?.mode !== b.mode || s.paymentBinding?.customerId !== b.customerId ||
        s.paymentBinding?.platformAccountId !== b.platformAccountId ||
        s.paymentBinding?.resourceId !== b.resourceId || s.paymentBinding?.resourceType !== b.resourceType ||
        s.paymentBinding?.databaseAffinity !== b.databaseAffinity ||
        s.stripeDraft.amount !== s.calculation.grossCents + allocatedCustomerFee(s) ||
        s.stripeDraft.applicationFeeAmount !== s.calculation.deductionCents + allocatedCustomerFee(s) ||
        s.stripeDraft.destinationNetCents !== s.calculation.supplierNetCents ||
        s.proposal.scope !== (s.collection.kind === "platform_ride" ? "ride" :
          s.collection.kind === "deferred_courier" ? "courier" : "merchant")) ||
      snapshots.reduce((n, s) => n + money(s.stripeDraft.amount), 0) !== root.rootAmountCents ||
      snapshots.reduce((n, s) => n + allocatedCustomerFee(s), 0) !== 220)
    throw new Error("Incomplete or inconsistent frozen collection allocation");
}

function storedCents(value: unknown) {
  const parts = String(value).match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!parts) throw new Error("Exact stored monetary value required");
  const result = Number(BigInt(parts[1]) * 100n + BigInt((parts[2] ?? "").padEnd(2, "0")));
  return money(result);
}
/** Validate frozen quote fields; never change a quote or compute a new rate. */
export async function prepareCollectionAllocation(c: { query(sql: string, p?: unknown[]): Promise<{ rows: any[] }> },
  attempt: any, facts: { subject: { id: string; scope: string };
    collection?: NonNullable<AccountingSnapshot["collection"]>["kind"] },
  calculation: AccountingSnapshot["calculation"], destination: string) {
  const kind = facts.subject.scope === "ride" ? "platform_ride" : facts.collection;
  if (!kind) return undefined;
  if ((kind === "platform_ride") !== (attempt.resource_type === "ride") ||
      kind !== (facts.subject.scope === "ride" ? "platform_ride" :
        facts.subject.scope === "merchant" ? "deferred_merchant" : "deferred_courier"))
    throw new Error("Collection role/resource mismatch");
  const table = kind === "platform_ride" ? "marketplace_rides" : "marketplace_orders";
  const r = (await c.query(`SELECT * FROM ${table} WHERE id=$1 FOR SHARE`, [attempt.resource_id])).rows[0];
  if (!r || r.customer_id !== attempt.customer_id || !r.pricing_snapshot ||
      r.pricing_snapshot.customerPlatformFeeCents !== 220)
    throw new Error("Owned versioned quote required; no legacy repricing");
  let rootFee = 0, chargeDestination: string | null = null;
  if (kind === "platform_ride") {
    if (r.driver_id !== facts.subject.id || storedCents(r.fare) !== calculation.grossCents ||
        storedCents(r.commission) !== calculation.deductionCents ||
        storedCents(r.driver_earnings) !== calculation.supplierNetCents ||
        attempt.amount_cents !== calculation.grossCents + 220 || attempt.stripe_destination_account_id)
      throw new Error("Stored ride allocation differs; do not reprice");
  } else {
    if (r.kind === "parcel" || r.delivery_settlement_policy !== "platform_courier_v1" ||
        !r.driver_id || storedCents(r.delivery_fee) <= 0 ||
        attempt.amount_cents !== storedCents(r.subtotal) + storedCents(r.delivery_fee) + 220)
      throw new Error("Owned non-parcel deferred-delivery quote required");
    if (kind === "deferred_merchant" ?
      r.provider_id !== facts.subject.id || calculation.grossCents !== storedCents(r.subtotal) ||
        calculation.deductionCents !== storedCents(r.commission) ||
        calculation.supplierNetCents !== storedCents(r.provider_earnings) :
      r.driver_id !== facts.subject.id || calculation.grossCents !== storedCents(r.delivery_fee) ||
        calculation.supplierNetCents !== storedCents(r.driver_earnings))
      throw new Error("Stored supplier entitlement differs from accepted GST allocation");
    rootFee = storedCents(r.commission) + 220 + storedCents(r.delivery_fee);
    const owners = (await c.query(`SELECT ${attempt.stripe_mode === "live" ? "stripe_live_account_id" : "stripe_account_id"}
      AS destination FROM marketplace_provider_accounts WHERE provider_id=$1 AND status='active'`, [r.provider_id])).rows;
    chargeDestination = owners.length === 1 ? owners[0].destination : null;
    if (!/^acct_[A-Za-z0-9_]+$/.test(chargeDestination ?? "") ||
        (kind === "deferred_merchant" && chargeDestination !== destination) ||
        (attempt.stripe_destination_account_id && attempt.stripe_destination_account_id !== chargeDestination))
      throw new Error("Owned merchant collection destination required");
  }
  return { kind, rootAmountCents: attempt.amount_cents, rootApplicationFeeCents: rootFee,
    chargeDestination, transferGroup: `nabya_${attempt.resource_type}_${attempt.resource_id}` } as NonNullable<AccountingSnapshot["collection"]>;
}

export interface CollectionContext {
  payout: any | null;
  credits: any[];
  recordedRefunds: any[];
  usedRecoveryIds?: string[];
}
export async function collectionContext(pool: AccountingPool, s: AccountingSnapshot, refundId?: string): Promise<CollectionContext> {
  const c = await pool.connect(), b = s.paymentBinding!;
  try {
    const payouts = (await c.query(`SELECT * FROM marketplace_payouts
      WHERE payment_id=$1 AND recipient_id=$2 AND recipient_type='courier'`, [b.attemptId, s.subjectId])).rows;
    if (payouts.length > 1) throw new Error("Ambiguous frozen transfer obligation");
    const payout = payouts[0] ?? null;
    if (payout && (payout.recipient_owner_id !== s.ownerId ||
        payout.stripe_destination_account_id !== b.destinationAccountId ||
        payout.resource_id !== b.resourceId || payout.resource_type !== b.resourceType ||
        payout.stripe_transfer_group !== s.collection!.transferGroup ||
        payout.amount_cents !== s.calculation.supplierNetCents ||
        payout.policy_version !== (s.collection!.kind === "platform_ride" ? "ride_driver_v1" : "platform_courier_v1")))
      throw new Error("Frozen owned transfer obligation mismatch");
    const credits = refundId ? (await c.query(`SELECT d.id,d.payload,p.id AS parent_id,p.payload AS original
      FROM marketplace_tax_documents d JOIN marketplace_tax_documents p ON p.id=d.parent_document_id
      WHERE d.kind='credit_note_draft' AND d.payload->>'stripeRefundId'=$1
      AND p.payload->'paymentBinding'->>'attemptId'=$2 AND p.environment=$3`,
    [refundId, b.attemptId, b.mode])).rows : [];
    const recordedRefunds = (await c.query(`SELECT i.body,d.parent_document_id FROM marketplace_tax_issuances i
      JOIN marketplace_tax_documents d ON d.id=i.source_document_id
      JOIN marketplace_tax_documents p ON p.id=d.parent_document_id
      WHERE i.kind='refund' AND p.payload->'paymentBinding'->>'attemptId'=$1 AND p.environment=$2`,
    [b.attemptId, b.mode])).rows;
    const priorCredits = refundId ? (await c.query(`SELECT i.body FROM marketplace_tax_issuances i
      JOIN marketplace_tax_documents d ON d.id=i.source_document_id
      JOIN marketplace_tax_documents p ON p.id=d.parent_document_id
      WHERE i.kind='credit_note' AND p.payload->'paymentBinding'->>'attemptId'=$1
      AND p.environment=$2 AND d.payload->>'stripeRefundId'<>$3`, [b.attemptId, b.mode, refundId])).rows : [];
    return { payout, credits, recordedRefunds, usedRecoveryIds: priorCredits.flatMap(r =>
      [...(r.body.evidence.applicationFeeRefundIds ?? []), ...(r.body.evidence.transferReversalIds ?? [])]) };
  } finally { c.release(); }
}
const list = (o: any) => {
  if (!Array.isArray(o.data) || o.has_more !== false) throw new Error("Complete transfer/recovery evidence required");
  return o.data as any[];
};
function rootFeeCredit(context: CollectionContext) {
  return context.credits.reduce((n, c) => n + (c.original.collection.kind === "deferred_courier"
    ? money(c.payload.customerRefundCents) : money(c.payload.stripeRefundProposal.applicationFeeCreditCents)), 0);
}
export async function collectionRefundRecovery(s: AccountingSnapshot, charge: any, event: any,
  read: StripeAccountingReader, context: CollectionContext) {
  let feeIds: string[] = [], reversalIds: string[] = [];
  if (s.collection!.kind === "deferred_merchant") {
    const expected = rootFeeCredit(context);
    const candidates = list(await read(`/v1/application_fees/${charge.application_fee.id}/refunds?limit=100`));
    const tagged = candidates.filter(r => r.metadata?.refund_id === event.data.object.id);
    const selected = tagged.length ? tagged : expected === 0 ? [] :
      candidates.filter(r => !r.metadata?.refund_id && r.amount === expected && !context.usedRecoveryIds?.includes(r.id));
    if ((!tagged.length && expected > 0 && selected.length !== 1) ||
        selected.some(r => context.usedRecoveryIds?.includes(r.id)))
      throw new Error("Ambiguous or previously allocated root fee recovery");
    feeIds = selected.map(r => r.id).sort();
    const refund = await read(`/v1/refunds/${event.data.object.id}`);
    reversalIds = refund.transfer_reversal ? [id(refund.transfer_reversal)] : [];
  } else {
    const { transfer } = await collectionTransfer(s, charge, read, context, event);
    if (transfer) reversalIds = list(await read(`/v1/transfers/${transfer.id}/reversals?limit=100`))
      .filter(r => id(r.source_refund) === event.data.object.id || r.metadata?.refund_id === event.data.object.id)
      .map(r => r.id).sort();
  }
  if (new Set([...feeIds, ...reversalIds]).size !== feeIds.length + reversalIds.length ||
      reversalIds.some(r => context.usedRecoveryIds?.includes(r)))
    throw new Error("Recovery already allocated to another refund");
  return { applicationFeeRefundIds: feeIds, transferReversalIds: reversalIds };
}

export async function collectionTransfer(s: AccountingSnapshot, charge: any, read: StripeAccountingReader,
  context: CollectionContext, event?: any) {
  const root = s.collection!, b = s.paymentBinding!;
  if (root.kind === "deferred_merchant") {
    const t = charge.transfer, f = charge.application_fee;
    if (t?.livemode !== (b.mode === "live") || f?.livemode !== (b.mode === "live") ||
        id(t.destination) !== root.chargeDestination || t.currency !== "aud" || id(t.source_transaction) !== charge.id ||
        f.amount !== root.rootApplicationFeeCents || f.currency !== "aud" || id(f.account) !== root.chargeDestination ||
        (id(f.charge) !== charge.id && id(f.originating_transaction) !== charge.id) ||
        t.amount - f.amount !== s.calculation.supplierNetCents)
      throw new Error("Merchant delivery-reserve allocation mismatch");
    return { transfer: t, net: money(money(t.amount) - money(t.amount_reversed) - (f.amount - money(f.amount_refunded))) };
  }
  const p = context.payout;
  let transferId = p?.stripe_transfer_id;
  if (!transferId && p && event?.type.startsWith("transfer.") && event.data.object.metadata?.payout_id === p.id)
    transferId = event.data.object.id; // Signed observed result may precede the worker's result persistence.
  if (!transferId) {
    const transfers = list(await read(`/v1/transfers?transfer_group=${encodeURIComponent(root.transferGroup)}&limit=100`));
    if (transfers.some(t => t.id !== id(charge.transfer) || t.livemode !== (b.mode === "live") ||
        t.transfer_group !== root.transferGroup))
      throw new Error("Unreconciled external transfer; never infer it is unpaid");
    if (event?.type.startsWith("transfer.")) throw new Error("Known transfer obligation required");
    return { transfer: null, net: 0 };
  }
  const t = await read(`/v1/transfers/${transferId}`);
  if (t.id !== transferId || t.livemode !== (b.mode === "live") ||
      t.currency !== "aud" || t.amount !== s.calculation.supplierNetCents ||
      id(t.destination) !== b.destinationAccountId || t.transfer_group !== root.transferGroup ||
      t.metadata?.payment_id !== b.attemptId || t.metadata?.payout_id !== p.id ||
      p.stripe_charge_id !== charge.id ||
      (root.kind === "platform_ride" ? id(t.source_transaction) !== charge.id ||
        t.metadata?.ride_id !== b.resourceId || t.metadata?.recipient_id !== s.subjectId :
        (t.source_transaction && id(t.source_transaction) !== charge.id) ||
        t.metadata?.order_id !== b.resourceId || t.metadata?.settlement_policy !== p.policy_version) ||
      (event?.type.startsWith("transfer.") && event.data.object.id !== t.id))
    throw new Error("Observed owned separate transfer mismatch");
  return { transfer: t, net: money(money(t.amount) - money(t.amount_reversed)) };
}

export async function verifyCollectionEvidence(input: IssuanceInput, s: AccountingSnapshot, event: any,
  pi: any, charge: any, read: StripeAccountingReader, context: CollectionContext) {
  const root = s.collection!, b = s.paymentBinding!, e = input.evidence;
  const provenance: Record<string, unknown> = { collection: root.kind, rootPaymentIntentId: pi.id,
    chargeId: charge.id, allocatedAmountCents: s.stripeDraft.amount, bankPayoutVerified: false };
  if (root.kind === "platform_ride" && (charge.transfer || charge.application_fee))
    throw new Error("Ride must remain a platform-collected charge");
  if (root.kind !== "platform_ride" && (charge.application_fee?.amount !== root.rootApplicationFeeCents ||
      charge.application_fee?.livemode !== (b.mode === "live") ||
      id(charge.application_fee?.account) !== root.chargeDestination ||
      charge.application_fee.currency !== "aud" ||
      (id(charge.application_fee.charge) !== charge.id && id(charge.application_fee.originating_transaction) !== charge.id)))
    throw new Error("Actual delivery reserve application fee mismatch");
  if (input.kind === "invoice" || input.kind === "payment") {
    if (!["payment_intent.succeeded", "checkout.session.completed", "checkout.session.async_payment_succeeded",
      "charge.succeeded", "charge.updated", "transfer.created", "transfer.updated", "transfer.reversed"].includes(event.type) ||
        e.amountCents !== s.stripeDraft.amount || e.applicationFeeCents !== s.stripeDraft.applicationFeeAmount ||
        e.destinationCents !== s.calculation.supplierNetCents || e.status !== "succeeded")
      throw new Error("Captured allocated payment evidence required");
    if (event.type.startsWith("transfer.")) await collectionTransfer(s, charge, read, context, event);
    return provenance; // Accrual/payment is NOT a claim that the supplier has been paid.
  }
  const observed = await collectionTransfer(s, charge, read, context, event);
  provenance.transferId = observed.transfer?.id ?? null;
  if (input.kind === "settlement") {
    const balance = charge.balance_transaction;
    const own = context.recordedRefunds.filter(r => r.body.subjectId === s.subjectId);
    const sum = (key: string) => own.reduce((n, r) => n + money(r.body.details[key]), 0);
    if (!balance || balance.status !== "available" || id(balance.source) !== charge.id ||
        balance.currency !== "aud" || balance.amount !== pi.amount ||
        balance.net !== balance.amount - money(balance.fee) ||
        context.recordedRefunds.reduce((n, r) => n + money(r.body.details.amountCents), 0) !== money(charge.amount_refunded) ||
        e.amountCents !== s.stripeDraft.amount - sum("amountCents") ||
        e.applicationFeeCents !== s.stripeDraft.applicationFeeAmount - sum("applicationFeeCreditCents") ||
        e.destinationCents !== observed.net ||
        e.processorFeeCents !== (root.kind === "deferred_courier" ? 0 : balance.fee))
      throw new Error("Available allocated settlement/refund evidence required");
    return { ...provenance, balanceTransactionId: balance.id, outstandingTransfer: !observed.transfer };
  }
  if (!event.type.startsWith("refund.")) throw new Error("Signed refund required");
  const refund = await read(`/v1/refunds/${event.data.object.id}`);
  if (refund.id !== event.data.object.id || refund.status !== "succeeded" || refund.currency !== "aud" ||
      (refund.livemode !== undefined && refund.livemode !== (b.mode === "live")) ||
      id(refund.payment_intent) !== pi.id || id(refund.charge) !== charge.id)
    throw new Error("Original captured refund required");
  assertCollectionBundle(context.credits.map(c => c.original));
  const own = context.credits.find(c => c.original.subjectId === s.subjectId);
  if (!own || context.credits.reduce((n, c) => n + money(c.payload.customerRefundCents), 0) !== refund.amount ||
      own.payload.customerRefundCents !== e.amountCents ||
      own.payload.stripeRefundProposal.applicationFeeCreditCents !== e.applicationFeeCents ||
      own.payload.stripeRefundProposal.supplierRecoveryCents !== e.destinationCents)
    throw new Error("Complete approved root refund allocation required");
  if (root.kind !== "platform_ride") {
    const f = charge.application_fee;
    const expected = rootFeeCredit(context);
    const candidates = list(await read(`/v1/application_fees/${f.id}/refunds?limit=100`));
    const matches = candidates.filter(r => r.metadata?.refund_id === refund.id);
    const selected = matches.length ? matches : expected === 0 ? [] :
      candidates.filter(r => !r.metadata?.refund_id && r.amount === expected && !context.usedRecoveryIds?.includes(r.id));
    if ((matches.length === 0 && expected > 0 && selected.length !== 1) ||
        selected.some(r => id(r.fee) !== f.id || r.currency !== "aud" || context.usedRecoveryIds?.includes(r.id)) ||
        selected.reduce((n, r) => n + money(r.amount), 0) !== expected ||
        (root.kind === "deferred_merchant" && JSON.stringify(selected.map(r => r.id).sort()) !==
          JSON.stringify(e.applicationFeeRefundIds)) ||
        (root.kind === "deferred_courier" && e.applicationFeeRefundIds?.length))
      throw new Error("Actual whole-root fee refund allocation required");
    provenance.rootApplicationFeeCreditCents = expected;
  }
  if (!observed.transfer) {
    provenance.recovery = "unpaid_supplier_liability_reduced_not_cash_recovered";
  } else if (root.kind === "deferred_merchant") {
    const reversalId = id(refund.transfer_reversal);
    if (!reversalId) throw new Error("Merchant source refund reversal required");
    const r = await read(`/v1/transfers/${observed.transfer.id}/reversals/${reversalId}`);
    if (r.id !== reversalId || id(r.transfer) !== observed.transfer.id || id(r.source_refund) !== refund.id ||
        r.currency !== "aud" || money(r.amount) - Number(provenance.rootApplicationFeeCreditCents) !== e.destinationCents ||
        JSON.stringify(e.transferReversalIds) !== JSON.stringify([r.id]))
      throw new Error("Merchant source recovery mismatch");
  } else {
    const reversals = list(await read(`/v1/transfers/${observed.transfer.id}/reversals?limit=100`))
      .filter(r => id(r.source_refund) === refund.id || r.metadata?.refund_id === refund.id);
    if (reversals.some(r => id(r.transfer) !== observed.transfer.id || r.currency !== "aud" ||
        context.usedRecoveryIds?.includes(r.id)) ||
        JSON.stringify(reversals.map(r => r.id).sort()) !== JSON.stringify(e.transferReversalIds) ||
        reversals.reduce((n, r) => n + money(r.amount), 0) !== e.destinationCents)
      throw new Error("Separate transfer refund recovery not proven");
    provenance.reversalIds = reversals.map(r => r.id);
  }
  return { ...provenance, rootRefundId: refund.id, rootRefundAmountCents: refund.amount };
}

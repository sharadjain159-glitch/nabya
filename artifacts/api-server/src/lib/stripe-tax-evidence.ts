import { digest } from "./provider-fee-agreements";
import { verifiedWebhookSignature, type FinancialStripeMode } from "./stripe-verification";
import type { AccountingSnapshot, IssuanceInput } from "./tax-issuance-service";
import { verifyCollectionEvidence, type CollectionContext } from "./stripe-tax-collections";

export interface StripeTaxProof { readonly verifiedStripeAccounting: true }
const proofs = new WeakMap<StripeTaxProof, { input: string; snapshot: string; provenance: Record<string, unknown> }>();
export function stripeTaxProvenance(proof: StripeTaxProof) {
  const value = proofs.get(proof);
  if (!value) throw new Error("Verified Stripe proof required");
  return structuredClone(value.provenance);
}
export function requireStripeTaxProof(proof: StripeTaxProof | undefined, input: IssuanceInput, snapshot?: string) {
  const found = proof && proofs.get(proof);
  if (!found || found.input !== digest(input) || (snapshot && found.snapshot !== snapshot))
    throw new Error("Verified payment-bound Stripe accounting proof required");
}
type ObjectValue = Record<string, any>;
export type StripeAccountingReader = (path: string) => Promise<ObjectValue>;
const id = (value: any) => typeof value === "string" ? value : value?.id;
const cents = (value: any) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid Stripe accounting cents");
  return value as number;
};
function objectMode(object: ObjectValue, mode: FinancialStripeMode) {
  if (object.livemode !== (mode === "live")) throw new Error("Stripe accounting mode mismatch");
  return object;
}
export function signedAccountingEvent(raw: Buffer, signature: string | undefined,
  secret: string, mode: FinancialStripeMode, now = Date.now()) {
  if (!secret.startsWith("whsec_") || !["test", "live"].includes(mode) || raw.length > 1024 * 1024)
    throw new Error("Stripe accounting signature configuration required");
  verifiedWebhookSignature(raw, signature, secret, now);
  const event = JSON.parse(raw.toString("utf8"));
  if (!/^evt_[A-Za-z0-9_]+$/.test(event.id) || event.account || !event.data?.object)
    throw new Error("Platform Stripe event required");
  objectMode(event, mode);
  // Refund objects do not have a livemode field in all API versions. Their mode
  // is proven by the signed event and the retrieved parent PI/charge/fee.
  if (!event.type?.startsWith("refund.") || event.data.object.livemode !== undefined)
    objectMode(event.data.object, mode);
  return event as ObjectValue;
}

/** No network/default key: only the caller's mode-isolated GET transport. */
export async function stripeTaxProof(input: IssuanceInput, snapshot: AccountingSnapshot,
  event: ObjectValue, read: StripeAccountingReader, signedEvent: ObjectValue, context?: CollectionContext) {
  // The event identity is registered below by the signature entry point, not JSON flags.
  if (!signedEvents.has(signedEvent) || event !== signedEvent)
    throw new Error("Signed accounting event required");
  const binding = snapshot.paymentBinding;
  const e = input.evidence;
  if (!binding || snapshot.environment !== "stripe" || e.environment !== "stripe" ||
      e.mode !== binding.mode || e.livemode !== (binding.mode === "live") ||
      e.paymentAttemptId !== binding.attemptId || e.customerIdentity !== binding.customerId ||
      e.eventId !== event.id) throw new Error("Stripe tax binding mismatch");
  const account = await read("/v1/account");
  if (account.id !== binding.platformAccountId) throw new Error("Stripe platform account mismatch");
  const originalPi = e.originalPaymentReference ?? (input.kind === "invoice" ? e.reference.replace(/:invoice$/, "") : e.reference);
  const piId = input.kind === "settlement" ? e.originalPaymentReference : originalPi;
  if (!/^pi_[A-Za-z0-9_]+$/.test(piId ?? "")) throw new Error("Stored PaymentIntent required");
  const pi = objectMode(await read(`/v1/payment_intents/${piId}`), binding.mode);
  if (pi.id !== piId || pi.status !== "succeeded" || pi.currency !== "aud" ||
      pi.metadata?.payment_id !== binding.attemptId || pi.metadata?.resource_id !== binding.resourceId ||
      pi.metadata?.resource_type !== binding.resourceType ||
      pi.amount !== (snapshot.collection?.rootAmountCents ?? snapshot.stripeDraft.amount) || pi.amount_received !== pi.amount ||
      (snapshot.collection ? (pi.application_fee_amount ?? 0) !== snapshot.collection.rootApplicationFeeCents :
        pi.application_fee_amount !== snapshot.stripeDraft.applicationFeeAmount) ||
      (id(pi.transfer_data?.destination) ?? null) !== (snapshot.collection ? snapshot.collection.chargeDestination : binding.destinationAccountId) ||
      (snapshot.collection && pi.transfer_group !== snapshot.collection.transferGroup))
    throw new Error("Stripe payment/fee/destination mismatch");
  const eventObject = event.data.object;
  const eventPi = event.type.startsWith("payment_intent.") ? eventObject.id : id(eventObject.payment_intent);
  if (snapshot.collection && event.type.startsWith("transfer.") ?
    eventObject.metadata?.payment_id !== binding.attemptId : eventPi !== piId)
    throw new Error("Event does not reference the bound payment");
  const chargeId = id(pi.latest_charge);
  if (!/^ch_[A-Za-z0-9_]+$/.test(chargeId ?? "")) throw new Error("Charge evidence pending");
  const charge = objectMode(await read(`/v1/charges/${chargeId}?expand[]=application_fee&expand[]=transfer&expand[]=balance_transaction`), binding.mode);
  if (charge.id !== chargeId || id(charge.payment_intent) !== piId || !charge.paid ||
      charge.currency !== "aud" || charge.amount !== pi.amount || charge.amount_captured !== pi.amount)
    throw new Error("Captured Stripe charge required");
  if (snapshot.collection) {
    if (!context) throw new Error("Trusted collection context required");
    const provenance = await verifyCollectionEvidence(input, snapshot, event, pi, charge, read, context);
    const proof: StripeTaxProof = Object.freeze({ verifiedStripeAccounting: true });
    proofs.set(proof, { input: digest(input), snapshot: digest(snapshot),
      provenance: { source: "signed_financial_event_and_mode_isolated_stripe_gets",
        platformAccountId: account.id, eventId: event.id, ...provenance } });
    return proof;
  }
  const fee = objectMode(charge.application_fee ?? {}, binding.mode);
  const transfer = objectMode(charge.transfer ?? {}, binding.mode);
  if (fee.id !== id(charge.application_fee) ||
      (id(fee.charge) !== chargeId && id(fee.originating_transaction) !== chargeId) ||
      id(fee.account) !== binding.destinationAccountId ||
      fee.amount !== pi.application_fee_amount || fee.currency !== "aud" ||
      id(transfer.destination) !== binding.destinationAccountId || transfer.currency !== "aud" ||
      id(transfer.source_transaction) !== chargeId ||
      transfer.amount - fee.amount !== snapshot.stripeDraft.destinationNetCents)
    throw new Error("Observed destination charge allocation mismatch");
  if (input.kind === "invoice" || input.kind === "payment") {
    if (!["payment_intent.succeeded", "checkout.session.completed", "checkout.session.async_payment_succeeded",
      "charge.succeeded"].includes(event.type) || e.status !== "succeeded" ||
        e.amountCents !== pi.amount || e.applicationFeeCents !== fee.amount ||
        e.destinationCents !== snapshot.stripeDraft.destinationNetCents)
      throw new Error("Successful payment event required");
  } else if (input.kind === "credit_note" || input.kind === "refund") {
    if (!["refund.created", "refund.updated"].includes(event.type) || !/^re_[A-Za-z0-9_]+$/.test(eventObject.id))
      throw new Error("Successful refund event required");
    const refund = await read(`/v1/refunds/${eventObject.id}`);
    if (refund.livemode !== undefined) objectMode(refund, binding.mode);
    if (refund.id !== eventObject.id || refund.status !== "succeeded" ||
        id(refund.payment_intent) !== piId || id(refund.charge) !== chargeId ||
        refund.currency !== "aud" || cents(refund.amount) !== e.amountCents)
      throw new Error("Original-linked succeeded Stripe refund required");
    const feeRefunds = await read(`/v1/application_fees/${fee.id}/refunds?limit=100`);
    if (feeRefunds.has_more !== false || !Array.isArray(feeRefunds.data))
      throw new Error("Complete application-fee recovery evidence required");
    const selected = e.applicationFeeRefundIds;
    if (!Array.isArray(selected) || new Set(selected).size !== selected.length)
      throw new Error("Explicit unique application-fee credit allocation required");
    const matching = feeRefunds.data.filter((r: ObjectValue) => selected.includes(r.id));
    if (matching.length !== selected.length) throw new Error("Application-fee credit missing");
    const feeCredit = matching.reduce((n: number, r: ObjectValue) => {
      if (id(r.fee) !== fee.id || r.currency !== "aud" ||
          (r.metadata?.refund_id && r.metadata.refund_id !== refund.id)) throw new Error("Fee refund parent mismatch");
      return n + cents(r.amount);
    }, 0);
    const reversalId = id(refund.transfer_reversal);
    const reversal = reversalId
      ? await read(`/v1/transfers/${transfer.id}/reversals/${reversalId}`) : null;
    if (reversal && (reversal.id !== reversalId || id(reversal.transfer) !== transfer.id || id(reversal.source_refund) !== refund.id ||
        reversal.currency !== "aud")) throw new Error("Refund transfer recovery mismatch");
    if (feeCredit !== e.applicationFeeCents || cents(cents(reversal?.amount ?? 0) - feeCredit) !== e.destinationCents ||
        input.kind === "refund" && e.reference !== refund.id)
      throw new Error("Unverified fee credit/transfer reversal");
  } else if (input.kind === "settlement") {
    const balance = charge.balance_transaction;
    if (!["charge.updated", "charge.succeeded", "payment_intent.succeeded"].includes(event.type) ||
        !balance || balance.status !== "available" || id(balance.source) !== chargeId ||
        balance.currency !== "aud" || balance.amount !== charge.amount ||
        balance.net !== balance.amount - cents(balance.fee) ||
        cents(balance.fee) !== e.processorFeeCents ||
        charge.amount - cents(charge.amount_refunded) !== e.amountCents ||
        fee.amount - cents(fee.amount_refunded) !== e.applicationFeeCents ||
        transfer.amount - cents(transfer.amount_reversed) - e.applicationFeeCents! !== e.destinationCents)
      throw new Error("Available Stripe settlement/recovery evidence required");
  }
  const proof: StripeTaxProof = Object.freeze({ verifiedStripeAccounting: true });
  proofs.set(proof, { input: digest(input), snapshot: digest(snapshot),
    provenance: { source: "signed_financial_event_and_mode_isolated_stripe_gets", platformAccountId: account.id,
      eventId: event.id, paymentIntentId: pi.id, chargeId: charge.id, applicationFeeId: fee.id, transferId: transfer.id } });
  return proof;
}
const signedEvents = new WeakSet<object>();
export function verifiedAccountingEvent(raw: Buffer, signature: string | undefined,
  secret: string, mode: FinancialStripeMode, now = Date.now()) {
  const event = signedAccountingEvent(raw, signature, secret, mode, now);
  signedEvents.add(event);
  return event;
}

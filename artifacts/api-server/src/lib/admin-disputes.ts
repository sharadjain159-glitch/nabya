import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db, marketplacePaymentDisputes as disputes, marketplacePaymentAttempts as payments } from "@workspace/db";
import { stripeRequest, StripeConnectError, type StripeMode } from "./stripe-connect";

const selection = {
  id: disputes.id, paymentId: disputes.paymentId, resourceType: disputes.resourceType,
  resourceId: disputes.resourceId, status: disputes.status, reason: disputes.reason,
  amountCents: disputes.amountCents, stripeDisputeId: disputes.stripeDisputeId,
  createdAt: disputes.createdAt, resolvedAt: disputes.resolvedAt,
  stripeMode: payments.stripeMode, currency: payments.currency,
  paymentIntentId: payments.stripePaymentIntentId, chargeId: payments.stripeChargeId,
  paymentAmountCents: payments.amountCents,
};
const linkedResource = and(eq(disputes.resourceId, payments.resourceId),
  eq(disputes.resourceType, payments.resourceType), inArray(disputes.resourceType, ["order", "ride"]));
type Row = Awaited<ReturnType<typeof localDispute>>;

function projection(row: NonNullable<Row>) {
  return {
    id: row.id, paymentId: row.paymentId, resourceType: row.resourceType,
    resourceId: row.resourceId, status: row.status, reason: row.reason,
    amountCents: row.amountCents, currency: row.currency, stripeMode: row.stripeMode,
    stripeDisputeId: row.stripeDisputeId, createdAt: row.createdAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
  };
}

export async function listAdminPaymentDisputes(options: {
  mode: StripeMode; limit: number; offset: number; resourceId?: string;
}) {
  const rows = await db.select(selection).from(disputes)
    .innerJoin(payments, eq(disputes.paymentId, payments.id))
    .where(and(linkedResource, eq(payments.stripeMode, options.mode),
      options.resourceId ? eq(disputes.resourceId, options.resourceId) : undefined))
    .orderBy(desc(disputes.createdAt), asc(disputes.id)).limit(options.limit).offset(options.offset);
  return rows.map(projection);
}

async function localDispute(id: string, mode: StripeMode) {
  const [row] = await db.select(selection).from(disputes)
    .innerJoin(payments, eq(disputes.paymentId, payments.id))
    .where(and(eq(disputes.id, id), linkedResource, eq(payments.stripeMode, mode))).limit(1);
  return row;
}

function objectId(value: unknown) {
  if (typeof value === "string") return value;
  return value && typeof value === "object" && "id" in value && typeof value.id === "string" ? value.id : null;
}

/** GET only. Deadline/status checks never change dispute, payment, payout or refund history. */
export async function getAdminPaymentDispute(id: string, mode: StripeMode) {
  const row = await localDispute(id, mode);
  if (!row) return null;
  const local = projection(row);
  if (!row.stripeDisputeId) return { ...local, verification: "unlinked" as const,
    stripeStatus: null, dueAt: null, checkedAt: null, needsResponse: null, hasEvidence: null, overdue: null };
  if (!/^du_[A-Za-z0-9_]{1,200}$/.test(row.stripeDisputeId) || !row.paymentIntentId) {
    throw new StripeConnectError("The dispute needs payment-link review", 409, "dispute_payment_mismatch");
  }
  const get = async (path: string) => {
    try { return await stripeRequest(path, { mode, method: "GET" }); }
    catch { throw new StripeConnectError("Current Stripe dispute details are unavailable. Retry or check Stripe Dashboard.",
      503, "dispute_details_unavailable"); }
  };
  const remote = await get(`/v1/disputes/${encodeURIComponent(row.stripeDisputeId)}`);
  const charge = objectId(remote.charge);
  let paymentIntent = objectId(remote.payment_intent);
  let linked = remote.id === row.stripeDisputeId && remote.livemode === (mode === "live") &&
    remote.amount === row.amountCents && remote.currency === row.currency.toLowerCase() &&
    Boolean(charge) && (!row.chargeId || row.chargeId === charge);
  if (!paymentIntent && linked && charge && /^ch_[A-Za-z0-9_]{1,200}$/.test(charge)) {
    const currentCharge = await get(`/v1/charges/${encodeURIComponent(charge)}`);
    paymentIntent = objectId(currentCharge.payment_intent);
    linked = currentCharge.id === charge && currentCharge.livemode === (mode === "live") &&
      currentCharge.amount === row.paymentAmountCents && currentCharge.currency === row.currency.toLowerCase();
  }
  if (!linked || paymentIntent !== row.paymentIntentId) {
    throw new StripeConnectError("Stripe dispute details do not match this payment", 409, "dispute_payment_mismatch");
  }
  const status = remote.status;
  const evidence = remote.evidence_details as Record<string, unknown> | undefined;
  const due = evidence?.due_by;
  if (typeof status !== "string" || !/^[a-z_]{1,80}$/.test(status) ||
      (due != null && due !== 0 && (!Number.isSafeInteger(due) || (due as number) < 0 || (due as number) > 8_640_000_000_000))) {
    throw new StripeConnectError("Stripe returned incomplete dispute details", 503, "dispute_details_invalid");
  }
  const dueAt = typeof due === "number" && due > 0 ? new Date(due * 1000).toISOString() : null;
  const needsResponse = status.endsWith("needs_response");
  return { ...local, verification: "verified" as const, stripeStatus: status, dueAt,
    checkedAt: new Date().toISOString(), needsResponse,
    hasEvidence: typeof evidence?.has_evidence === "boolean" ? evidence.has_evidence : null,
    overdue: needsResponse && (evidence?.past_due === true || (dueAt !== null && Date.parse(dueAt) < Date.now())) };
}

import { logger } from "./logger";
import { financialFailureCode } from "./financial-diagnostics";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  db,
  withFinancialOrderLock,
  marketplaceOrders,
  marketplaceRides,
  marketplacePaymentAttempts,
  marketplacePaymentDisputes,
  marketplacePaymentEvents,
  marketplacePayouts,
  marketplaceRefunds,
} from "@workspace/db";
import { StripeConnectError, stripeRequest, assertStripeFinancialMode, stripeModeMarkerMatches, type StripeObject } from "./stripe-connect";
import { paymentStripeMode } from "./stripe-verification";
import { courierReversalTarget } from "./refund-allocation";
import { closeReconciledRefundCases } from "./refund-case-resolution";
import { PARCEL_COMPLETION_SETTLEMENT_POLICY } from "./marketplace-payments";

const IDEMPOTENCY_WINDOW_MS = 23 * 60 * 60 * 1000;
type Attempt = typeof marketplacePaymentAttempts.$inferSelect;
type Refund = typeof marketplaceRefunds.$inferSelect;

async function requestForPayment(
  attempt: Attempt, path: string, options: Parameters<typeof stripeRequest>[1] = {},
) {
  const mode = paymentStripeMode(attempt);
  assertStripeFinancialMode(mode);
  return stripeRequest(path, { ...options, mode });
}

function objectId(value: unknown) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "id" in value) {
    const id = (value as { id?: unknown }).id;
    return typeof id === "string" ? id : null;
  }
  return null;
}

async function isCompletionHeldParcelPayment(attempt: Attempt) {
  if (attempt.resourceType !== "order") return false;
  const [order] = await db.select().from(marketplaceOrders).where(and(
    eq(marketplaceOrders.id, attempt.resourceId), eq(marketplaceOrders.customerId, attempt.customerId),
    eq(marketplaceOrders.paymentId, attempt.id),
  )).limit(1);
  const held = order?.kind === "parcel" && order.deliverySettlementPolicy === PARCEL_COMPLETION_SETTLEMENT_POLICY;
  if (held && attempt.stripeDestinationAccountId !== null) {
    throw new StripeConnectError("Held Parcel payment has an unexpected capture destination", 409, "parcel_platform_charge_mismatch");
  }
  return held;
}

async function reconcileCourierReversal(attempt: Attempt, refundedCents: number, latestRefund: Date) {
  if (refundedCents === 0) return;
  return withFinancialOrderLock(attempt.resourceId, () => db.transaction(async (tx) => {
    // Re-read the cumulative target under the same lock as transfer creation.
    // Stripe GET, POST and the local record are serialized across all workers.
    const currentRefunds = await tx.select().from(marketplaceRefunds)
      .where(eq(marketplaceRefunds.paymentId, attempt.id));
    const currentTotal = currentRefunds
      .filter((refund) => refund.status === "succeeded" || refund.status === "reconciliation_required")
      .reduce((sum, refund) => sum + refund.amountCents, 0);
    if (currentTotal < refundedCents || currentTotal > attempt.amountCents) {
      throw new StripeConnectError("Cumulative refund amount changed unexpectedly", 503, "refund_total_unverified");
    }
    const payouts = await tx.select().from(marketplacePayouts).where(and(
      eq(marketplacePayouts.paymentId, attempt.id),
      eq(marketplacePayouts.resourceId, attempt.resourceId),
      eq(marketplacePayouts.recipientType, "courier"),
    ));
    for (const payout of payouts) {
      if (!payout.stripeTransferId) {
        throw new StripeConnectError("Courier transfer outcome requires reconciliation", 503, "courier_transfer_unresolved");
      }
      const path = `/v1/transfers/${encodeURIComponent(payout.stripeTransferId)}`;
      const transfer = await requestForPayment(attempt, path);
      const metadata = (transfer.metadata as StripeObject | undefined) ?? {};
      if (!stripeModeMarkerMatches(transfer.livemode, paymentStripeMode(attempt)) ||
          transfer.id !== payout.stripeTransferId ||
          transfer.amount !== payout.amountCents ||
          transfer.currency !== "aud" ||
          objectId(transfer.destination) !== payout.stripeDestinationAccountId ||
          transfer.transfer_group !== payout.stripeTransferGroup ||
          metadata.payout_id !== payout.id ||
          (attempt.resourceType === "order" ? metadata.order_id : metadata.ride_id) !== attempt.resourceId ||
          metadata.payment_id !== attempt.id ||
          !Number.isSafeInteger(transfer.amount_reversed) ||
          (transfer.amount_reversed as number) > payout.amountCents) {
        throw new StripeConnectError("Courier transfer does not match the stored obligation", 409, "courier_transfer_mismatch");
      }
      const target = courierReversalTarget(payout.amountCents, currentTotal, attempt.amountCents);
      let reversed = transfer.amount_reversed as number;
      let reversalId = payout.stripeTransferReversalId;
      if (reversed < target) {
        if (Date.now() - latestRefund.getTime() >= IDEMPOTENCY_WINDOW_MS) {
          throw new StripeConnectError("Courier reversal needs manual reconciliation after the idempotency window", 409, "courier_reversal_unknown");
        }
        const reversal = await requestForPayment(attempt, `${path}/reversals`, {
          method: "POST",
          idempotencyKey: `nabya-courier-refund:${attempt.id}:${target}`,
          body: {
            amount: target - reversed,
            "metadata[payment_id]": attempt.id,
            [`metadata[${attempt.resourceType === "order" ? "order_id" : "ride_id"}]`]: attempt.resourceId,
            "metadata[refund_total_cents]": target,
          },
        });
        if (!objectId(reversal.id) || objectId(reversal.transfer) !== payout.stripeTransferId ||
            reversal.amount !== target - reversed) {
          throw new StripeConnectError("Courier reversal response could not be verified", 502, "courier_reversal_unverified");
        }
        reversalId = reversal.id as string;
        const verified = await requestForPayment(attempt, path);
        reversed = verified.amount_reversed as number;
        if (!Number.isSafeInteger(reversed) || reversed < target || reversed > payout.amountCents) {
          throw new StripeConnectError("Courier reversal has not been confirmed at Stripe", 503, "courier_reversal_unverified");
        }
      }
      const status = reversed === payout.amountCents ? "reversed" : reversed > 0 ? "partially_reversed" : "succeeded";
      await tx.update(marketplacePayouts).set({
        status,
        settlementStatus: status,
        stripeTransferReversalId: reversalId,
        failureCode: null,
        reconciledAt: new Date(),
      }).where(eq(marketplacePayouts.id, payout.id));
    }
  }));
}

async function stripeRefundList(attempt: Attempt) {
  if (!attempt.stripePaymentIntentId) {
    throw new StripeConnectError("Stripe PaymentIntent is missing", 409, "payment_intent_missing");
  }
  const params = new URLSearchParams({ payment_intent: attempt.stripePaymentIntentId, limit: "100" });
  const list = await requestForPayment(attempt, `/v1/refunds?${params.toString()}`);
  if (!Array.isArray(list.data) || list.has_more !== false) {
    throw new StripeConnectError("Stripe refund history is incomplete", 503, "refund_history_incomplete");
  }
  return list.data as StripeObject[];
}

async function verifyProviderDestinationReversal(attempt: Attempt, refunds: StripeObject[], refundedCents: number) {
  if (!refundedCents) return;
  const parcelHeld = await isCompletionHeldParcelPayment(attempt);
  const succeeded = refunds.filter((refund) => refund.status === "succeeded");
  if (attempt.resourceType === "order" && !parcelHeld && succeeded.some((refund) => !objectId(refund.transfer_reversal))) {
    throw new StripeConnectError("Provider transfer reversal is missing at Stripe", 409, "provider_reversal_missing");
  }
  const intent = await requestForPayment(attempt, `/v1/payment_intents/${encodeURIComponent(attempt.stripePaymentIntentId!)}`);
  const chargeId = objectId(intent.latest_charge);
  if (!stripeModeMarkerMatches(intent.livemode, paymentStripeMode(attempt)) ||
      intent.id !== attempt.stripePaymentIntentId || !chargeId ||
      intent.amount !== attempt.amountCents || intent.currency !== attempt.currency) {
    throw new StripeConnectError("Original Stripe charge could not be verified", 409, "provider_charge_mismatch");
  }
  const charge = await requestForPayment(attempt, `/v1/charges/${encodeURIComponent(chargeId)}`);
  if (parcelHeld) {
    const metadata = (charge.metadata as StripeObject | undefined) ?? {};
    if (!stripeModeMarkerMatches(charge.livemode, paymentStripeMode(attempt)) || charge.id !== chargeId ||
        objectId(charge.payment_intent) !== attempt.stripePaymentIntentId ||
        charge.amount !== attempt.amountCents || charge.currency !== attempt.currency ||
        objectId(charge.transfer) || objectId((charge.transfer_data as StripeObject | undefined)?.destination) ||
        (charge.application_fee_amount != null && charge.application_fee_amount !== 0) ||
        charge.transfer_group !== attempt.stripeTransferGroup || metadata.payment_id !== attempt.id ||
        metadata.resource_type !== "order" || metadata.resource_id !== attempt.resourceId ||
        metadata.settlement_policy !== PARCEL_COMPLETION_SETTLEMENT_POLICY) {
      throw new StripeConnectError("Original Parcel charge is not the verified platform-held payment", 409, "parcel_platform_charge_mismatch");
    }
    return;
  }
  if (attempt.resourceType === "ride") {
    if (!stripeModeMarkerMatches(charge.livemode, paymentStripeMode(attempt)) ||
        charge.id !== chargeId || objectId(charge.payment_intent) !== attempt.stripePaymentIntentId ||
        charge.amount !== attempt.amountCents || charge.currency !== attempt.currency ||
        objectId((charge.transfer_data as StripeObject | undefined)?.destination)) {
      throw new StripeConnectError("Original platform ride charge does not match its payment", 409, "ride_charge_mismatch");
    }
    return;
  }
  const destination = (charge.transfer_data as StripeObject | undefined)?.destination;
  const transferId = objectId(charge.transfer);
  if (!stripeModeMarkerMatches(charge.livemode, paymentStripeMode(attempt)) ||
      charge.id !== chargeId || objectId(charge.payment_intent) !== attempt.stripePaymentIntentId ||
      charge.amount !== attempt.amountCents || charge.currency !== attempt.currency ||
      charge.transfer_group !== attempt.stripeTransferGroup ||
      objectId(destination) !== attempt.stripeDestinationAccountId || !transferId ||
      (attempt.stripeChargeId && attempt.stripeChargeId !== chargeId)) {
    throw new StripeConnectError("Original provider destination does not match NABYA records", 409, "provider_charge_mismatch");
  }
  const transfer = await requestForPayment(attempt, `/v1/transfers/${encodeURIComponent(transferId)}`);
  if (!stripeModeMarkerMatches(transfer.livemode, paymentStripeMode(attempt)) ||
      transfer.id !== transferId || transfer.amount !== attempt.amountCents ||
      transfer.currency !== attempt.currency ||
      objectId(transfer.destination) !== attempt.stripeDestinationAccountId ||
      transfer.transfer_group !== attempt.stripeTransferGroup ||
      transfer.amount_reversed !== refundedCents) {
    throw new StripeConnectError("Provider transfer reversal does not match the refunded total", 409, "provider_reversal_mismatch");
  }
  for (const refund of succeeded) {
    const reversalId = objectId(refund.transfer_reversal)!;
    const reversal = await requestForPayment(attempt,
      `/v1/transfers/${encodeURIComponent(transferId)}/reversals/${encodeURIComponent(reversalId)}`,
    );
    if (reversal.id !== reversalId || objectId(reversal.transfer) !== transferId ||
        reversal.amount !== refund.amount) {
      throw new StripeConnectError("Provider transfer reversal does not match its refund", 409, "provider_reversal_mismatch");
    }
  }
}

/**
 * Retrieve actual Stripe refunds, reconcile them under the payment lock, then
 * reverse the separately transferred courier share. Duplicate webhooks retry
 * the external reconciliation even if their event ID was already recorded.
 */
export async function reconcileOrderStripeRefunds(
  paymentId: string,
  event?: { id: string; type: string; signature: string; amountRefunded?: number },
) {
  const [attempt] = await db.select().from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, paymentId));
  if (!attempt || !["order", "ride"].includes(attempt.resourceType)) {
    throw new StripeConnectError("Payment not found", 404, "payment_not_found");
  }
  assertStripeFinancialMode(paymentStripeMode(attempt));
  const resourceTable = attempt.resourceType === "order" ? marketplaceOrders : marketplaceRides;
  const stripeRefunds = await stripeRefundList(attempt);
  for (const refund of stripeRefunds) {
    if (typeof refund.id !== "string" || !Number.isSafeInteger(refund.amount) ||
        (refund.amount as number) <= 0 || refund.currency !== attempt.currency ||
        objectId(refund.payment_intent) !== attempt.stripePaymentIntentId) {
      throw new StripeConnectError("Stripe refund does not match the order payment", 409, "refund_mismatch");
    }
  }
  const total = stripeRefunds
    .filter((refund) => refund.status === "succeeded")
    .reduce((sum, refund) => sum + (refund.amount as number), 0);
  const pending = stripeRefunds.some((refund) =>
    refund.status === "pending" || refund.status === "requires_action");
  if (total > attempt.amountCents || (event?.amountRefunded != null && total < event.amountRefunded)) {
    throw new StripeConnectError("Stripe refund total could not be verified", 503, "refund_total_unverified");
  }
  const state = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`payment:${paymentId}`}))`);
    if (event) {
      await tx.insert(marketplacePaymentEvents).values({
        id: `stripe-event-${randomUUID()}`,
        eventId: event.id,
        paymentId,
        eventType: event.type,
        signature: event.signature,
        signatureValid: "verified",
      }).onConflictDoNothing({ target: marketplacePaymentEvents.eventId });
    }
    const rows = await tx.select().from(marketplaceRefunds)
      .where(eq(marketplaceRefunds.paymentId, paymentId));
    if (rows.some((row) => row.status === "succeeded" && !row.stripeRefundId)) {
      throw new StripeConnectError("Local-only refunds require manual reconciliation", 409, "refund_reconciliation_required");
    }
    const knownIds = new Set(stripeRefunds.map((refund) => refund.id));
    if (rows.some((row) => row.status === "succeeded" &&
        row.stripeRefundId && !knownIds.has(row.stripeRefundId))) {
      throw new StripeConnectError("Previously recorded Stripe refund is missing", 503, "refund_history_incomplete");
    }
    const unconfirmedLocal = rows.some((row) =>
      row.status === "processing" &&
      (!row.stripeRefundId || !knownIds.has(row.stripeRefundId)));
    for (const refund of stripeRefunds) {
      const metadata = (refund.metadata as StripeObject | undefined) ?? {};
      const linked = rows.find((row) =>
        row.stripeRefundId === refund.id ||
        (typeof metadata.nabya_refund_id === "string" && row.id === metadata.nabya_refund_id));
      const status = refund.status === "succeeded"
        ? "reconciliation_required"
        : refund.status === "failed" || refund.status === "canceled"
          ? "failed"
          : "processing";
      if (linked) {
        if (linked.amountCents !== refund.amount) {
          throw new StripeConnectError("Local and Stripe refund amounts differ", 409, "refund_mismatch");
        }
        await tx.update(marketplaceRefunds)
          .set({ status, stripeRefundId: refund.id as string, providerReference: refund.id as string })
          .where(eq(marketplaceRefunds.id, linked.id));
      } else {
        await tx.insert(marketplaceRefunds).values({
          id: `stripe-refund-${randomUUID()}`,
          paymentId,
          resourceType: attempt.resourceType,
          resourceId: attempt.resourceId,
          amountCents: refund.amount as number,
          reason: "stripe_event",
          idempotencyKey: `stripe-external-refund:${refund.id}`,
          status,
          stripeRefundId: refund.id as string,
          providerReference: refund.id as string,
        }).onConflictDoNothing({ target: marketplaceRefunds.idempotencyKey });
      }
    }
    const status = total === attempt.amountCents ? "refunded" : total ? "partially_refunded" : "paid";
    const stillProcessing = (pending || unconfirmedLocal) && total === 0;
    const [currentAttempt] = await tx.select({ status: marketplacePaymentAttempts.status })
      .from(marketplacePaymentAttempts).where(eq(marketplacePaymentAttempts.id, paymentId));
    const disputed = currentAttempt?.status === "disputed";
    await tx.update(marketplacePaymentAttempts)
      .set({ status: disputed ? "disputed" : stillProcessing ? "paid" : status, updatedAt: new Date() })
      .where(eq(marketplacePaymentAttempts.id, paymentId));
    await tx.update(resourceTable)
      .set({ paymentStatus: disputed ? "disputed" : stillProcessing ? "processing" : status })
      .where(and(eq(resourceTable.id, attempt.resourceId), eq(resourceTable.paymentId, paymentId)));
    if (status === "refunded") {
      await tx.update(resourceTable).set({ status: "cancelled" }).where(and(
        eq(resourceTable.id, attempt.resourceId),
        eq(resourceTable.paymentId, paymentId),
        sql`lower(${resourceTable.status}) not in ('delivered', 'completed', 'trip completed', 'cancelled')`,
      ));
    }
    return { refundedCents: total, status: disputed ? "disputed" : stillProcessing ? "processing" : status };
  });
  if (state.refundedCents) {
    let providerError: unknown;
    try {
      await verifyProviderDestinationReversal(attempt, stripeRefunds, state.refundedCents);
    } catch (error) {
      providerError = error;
    }
    const [latest] = await db.select({ createdAt: marketplaceRefunds.createdAt })
      .from(marketplaceRefunds).where(eq(marketplaceRefunds.paymentId, paymentId))
      .orderBy(desc(marketplaceRefunds.createdAt)).limit(1);
    let courierError: unknown;
    try {
      await reconcileCourierReversal(attempt, state.refundedCents, latest?.createdAt ?? new Date());
    } catch (error) {
      await db.update(marketplacePayouts)
        .set({ status: "reconciliation_required", settlementStatus: "reconciliation_required", failureCode: "refund_courier_reversal_pending" })
        .where(and(eq(marketplacePayouts.paymentId, paymentId), eq(marketplacePayouts.recipientType, "courier")));
      courierError = error;
    }
    if (providerError || courierError) {
      throw providerError ?? courierError;
    }
    const succeededIds = stripeRefunds
      .filter((refund) => refund.status === "succeeded")
      .map((refund) => refund.id as string);
    await db.update(marketplaceRefunds).set({ status: "succeeded" })
      .where(and(
        eq(marketplaceRefunds.paymentId, paymentId),
        inArray(marketplaceRefunds.stripeRefundId, succeededIds),
      ));
  }
  if (state.status === "refunded") await closeReconciledRefundCases(paymentId);
  return state;
}

function isDefiniteRefundRejection(error: unknown): error is StripeConnectError {
  return error instanceof StripeConnectError && error.stripeResponseStatus === 400 &&
    error.stripeErrorType === "invalid_request_error" &&
    ["charge_disputed", "charge_already_refunded", "amount_too_large", "parameter_invalid_integer",
      "parameter_missing", "resource_missing"].includes(error.code);
}

async function recordRejectedRefund(attempt: Attempt, refund: Refund, error: StripeConnectError) {
  await withFinancialOrderLock(attempt.resourceId, () => db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`payment:${attempt.id}`}))`);
    const [updated] = await tx.update(marketplaceRefunds).set({ status: "failed" }).where(and(
      eq(marketplaceRefunds.id, refund.id), eq(marketplaceRefunds.status, "processing"),
      sql`${marketplaceRefunds.stripeRefundId} is null`,
    )).returning();
    if (!updated) return; // A concurrent webhook may already have bound a real refund.
    await tx.insert(marketplacePaymentEvents).values({
      id: `stripe-event-${randomUUID()}`,
      eventId: `stripe-api-refund-rejected:${refund.id}:${error.stripeRequestId ?? "no-request-id"}`,
      paymentId: attempt.id, eventType: `refund.request_rejected.${error.code}`,
      signature: "stripe_api_rejection", signatureValid: "verified_api", sequence: error.stripeResponseStatus,
    }).onConflictDoNothing({ target: marketplacePaymentEvents.eventId });
  }));
  // Refresh from complete Stripe evidence; never restore a stale paid snapshot.
  try { await reconcileOrderStripeRefunds(attempt.id); }
  catch (cause) {
    logger.warn({ code: financialFailureCode(cause), stage: "rejected_refund_reconciliation",
      paymentId: attempt.id, refundId: refund.id }, "Rejected refund recorded; payment reconciliation still requires review");
  }
}

export async function createAdminOrderStripeRefund(
  orderId: string,
  amountCents: number | undefined,
  reason: string,
  idempotencyKey: string,
) {
  return createAdminResourceStripeRefund("order", orderId, amountCents, reason, idempotencyKey);
}

export async function createAdminResourceStripeRefund(
  resourceType: "order" | "ride", orderId: string, amountCents: number | undefined,
  reason: string, idempotencyKey: string,
) {
  const resourceTable = resourceType === "order" ? marketplaceOrders : marketplaceRides;
  const key = `nabya-admin-${resourceType}-refund:${orderId}:${idempotencyKey}`;
  const reserved = await withFinancialOrderLock(orderId, () => db.transaction(async (tx) => {
    const [order] = await tx.select().from(resourceTable)
      .where(eq(resourceTable.id, orderId));
    if (!order?.paymentId) throw new StripeConnectError("Paid order not found", 404, "order_payment_not_found");
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`payment:${order.paymentId}`}))`);
    const [attempt] = await tx.select().from(marketplacePaymentAttempts)
      .where(eq(marketplacePaymentAttempts.id, order.paymentId));
    if (!attempt || attempt.resourceType !== resourceType || attempt.resourceId !== order.id ||
        !attempt.stripePaymentIntentId || !["paid", "partially_refunded", "refunded"].includes(attempt.status)) {
      throw new StripeConnectError("Verified paid Stripe order is required", 409, "order_not_refundable");
    }
    assertStripeFinancialMode(paymentStripeMode(attempt));
    const rows = await tx.select().from(marketplaceRefunds)
      .where(eq(marketplaceRefunds.paymentId, attempt.id));
    const existing = rows.find((row) => row.idempotencyKey === key);
    if (existing) {
      if (amountCents != null && amountCents !== existing.amountCents || reason !== existing.reason) {
        throw new StripeConnectError("Refund idempotency key was used for another request", 409, "refund_idempotency_conflict");
      }
      return { attempt, refund: existing, duplicate: true };
    }
    if (order.paymentStatus !== "paid" && order.paymentStatus !== "partially_refunded") {
      throw new StripeConnectError("Order is not in a refundable paid state", 409, "order_not_refundable");
    }
    const [dispute] = await tx.select({ id: marketplacePaymentDisputes.id })
      .from(marketplacePaymentDisputes).where(eq(marketplacePaymentDisputes.paymentId, attempt.id)).limit(1);
    if (dispute || rows.some((row) => row.status === "processing" || row.status === "reconciliation_required")) {
      throw new StripeConnectError("Payment requires reconciliation before another refund", 409, "refund_reconciliation_required");
    }
    if (rows.some((row) => row.status === "succeeded" && !row.stripeRefundId)) {
      throw new StripeConnectError("A local-only refund needs manual Stripe reconciliation", 409, "refund_reconciliation_required");
    }
    const refunded = rows.filter((row) => row.status === "succeeded")
      .reduce((sum, row) => sum + row.amountCents, 0);
    const remaining = attempt.amountCents - refunded;
    const amount = amountCents ?? remaining;
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > remaining) {
      throw new StripeConnectError("Refund exceeds the remaining paid balance", 400, "refund_amount_invalid");
    }
    const [unresolvedPayout] = await tx.select().from(marketplacePayouts).where(and(
      eq(marketplacePayouts.paymentId, attempt.id), eq(marketplacePayouts.recipientType, "courier"),
    )).limit(1);
    if (unresolvedPayout && !unresolvedPayout.stripeTransferId) {
      throw new StripeConnectError("Courier transfer outcome must be reconciled first", 409, "courier_transfer_unresolved");
    }
    const [refund] = await tx.insert(marketplaceRefunds).values({
      id: `stripe-refund-${randomUUID()}`,
      paymentId: attempt.id,
      resourceType,
      resourceId: order.id,
      amountCents: amount,
      reason,
      idempotencyKey: key,
      status: "processing",
    }).returning();
    await tx.update(resourceTable)
      .set({ paymentStatus: "processing" })
      .where(and(eq(resourceTable.id, orderId), eq(resourceTable.paymentId, attempt.id)));
    return { attempt, refund, duplicate: false };
  }));
  const { attempt, refund } = reserved;
  const parcelHeld = await isCompletionHeldParcelPayment(attempt);
  if (refund.status === "failed") {
    throw new StripeConnectError("This refund failed; use a new Admin request after review", 409, "refund_failed");
  }
  if (!refund.stripeRefundId) {
    if (Date.now() - refund.createdAt.getTime() >= IDEMPOTENCY_WINDOW_MS) {
      throw new StripeConnectError("Refund outcome must be manually reconciled before retry", 409, "refund_outcome_unknown");
    }
    let stripeRefund: StripeObject;
    try {
      stripeRefund = await requestForPayment(attempt, "/v1/refunds", {
      method: "POST",
      idempotencyKey: key,
      body: {
        payment_intent: attempt.stripePaymentIntentId!,
        amount: refund.amountCents,
        ...(attempt.resourceType === "order" && !parcelHeld ? {
          reverse_transfer: true, refund_application_fee: true,
        } : {}),
        "metadata[nabya_refund_id]": refund.id,
        "metadata[payment_id]": attempt.id,
      },
    });
    } catch (error) {
      if (isDefiniteRefundRejection(error)) await recordRejectedRefund(attempt, refund, error);
      throw error;
    }
    if (typeof stripeRefund.id !== "string" ||
        stripeRefund.amount !== refund.amountCents ||
        objectId(stripeRefund.payment_intent) !== attempt.stripePaymentIntentId) {
      throw new StripeConnectError("Stripe refund response must be reconciled manually", 502, "refund_response_unverified");
    }
    await db.update(marketplaceRefunds).set({
      stripeRefundId: stripeRefund.id, providerReference: stripeRefund.id,
    }).where(eq(marketplaceRefunds.id, refund.id));
  }
  const state = await reconcileOrderStripeRefunds(attempt.id);
  const [current] = await db.select().from(marketplaceRefunds).where(eq(marketplaceRefunds.id, refund.id));
  return {
    duplicate: reserved.duplicate,
    refundId: refund.id,
    status: current?.status ?? "processing",
    stripeRefundId: current?.stripeRefundId ?? null,
    paymentStatus: state.status,
  };
}

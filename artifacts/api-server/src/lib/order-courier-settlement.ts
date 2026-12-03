import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import {
  db,
  withFinancialOrderLock,
  marketplaceDriverAccounts,
  marketplaceDriverProfiles,
  marketplaceOrders,
  marketplacePaymentAttempts,
  marketplacePaymentDisputes,
  marketplacePayouts,
  marketplaceProviderAccounts,
  marketplaceRefunds,
} from "@workspace/db";
import {
  reconcileStripeProcessingFee,
  StripeConnectError,
  stripeRequest,
  assertStripeFinancialMode,
  liveDestinationAccountFor,
  stripeModeMarkerMatches,
  type StripeObject,
} from "./stripe-connect";
import { isHistoricalDriverProfileId } from "./marketplace-stage2-backfill";
import { completionHoldsPayout } from "./completion-confirmation";
import { isMarketplacePayoutReady } from "./marketplace-readiness";
import { assertFrozenCheckoutRecipient } from "./checkout-allocation";
import { NABYA_COURIER_COMMISSION_LABEL, findPaymentResource, PARCEL_COMPLETION_SETTLEMENT_POLICY } from "./marketplace-payments";
import { commissionInCents, quotedCustomerFee } from "./pricing-policy";
import { paymentStripeMode } from "./stripe-verification";
export const PLATFORM_COURIER_SETTLEMENT_POLICY = "platform_courier_v1";

const RETRY_DELAY_MS = 5 * 60 * 1000;
const ACTIVE_CLAIM_MS = 2 * 60 * 1000;
const STRIPE_IDEMPOTENCY_WINDOW_MS = 23 * 60 * 60 * 1000;
const RUN_LIMIT = 100;

type OrderRow = typeof marketplaceOrders.$inferSelect;
type PayoutRow = typeof marketplacePayouts.$inferSelect;

type SettlementResult =
  | { status: "transferred"; payout: PayoutRow }
  | { status: "pending"; payout: PayoutRow; reason: string }
  | { status: "in_progress"; payout: PayoutRow }
  | { status: "held"; orderId: string; reason: string };

function requirePayout(
  payout: PayoutRow | undefined,
  operation: string,
): PayoutRow {
  if (!payout) {
    throw new Error(`Courier payout disappeared during ${operation}`);
  }
  return payout;
}

function cents(value: string | number) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return null;
  const valueCents = Math.round(amount * 100);
  return Number.isSafeInteger(valueCents) ? valueCents : null;
}

function stripeId(value: unknown) {
  if (typeof value === "string" && value.trim()) return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const id = (value as StripeObject).id;
    if (typeof id === "string" && id.trim()) return id;
  }
  return null;
}

function held(orderId: string, reason: string): SettlementResult {
  return { status: "held", orderId, reason };
}

function payoutKey(orderId: string, policy = PLATFORM_COURIER_SETTLEMENT_POLICY) {
  return `nabya-order-courier-${orderId}-${policy}`;
}

function completionHeldParcel(order: OrderRow) {
  return order.kind === "parcel" && order.deliverySettlementPolicy === PARCEL_COMPLETION_SETTLEMENT_POLICY;
}

function validSettlementOrder(order: OrderRow) {
  return (
    ((order.deliverySettlementPolicy === PLATFORM_COURIER_SETTLEMENT_POLICY && order.kind !== "parcel") || completionHeldParcel(order)) &&
    order.paymentStatus === "paid" &&
    ["delivered", "completed"].includes(order.status.trim().toLowerCase()) &&
    Boolean(order.paymentId) &&
    Boolean(order.driverId) &&
    cents(order.driverEarnings) !== null &&
    (cents(order.driverEarnings) ?? 0) > 0
  );
}

async function verifyNoRefundOrDispute(paymentId: string) {
  const [refund] = await db
    .select({ id: marketplaceRefunds.id })
    .from(marketplaceRefunds)
    .where(and(
      eq(marketplaceRefunds.paymentId, paymentId),
      inArray(marketplaceRefunds.status, ["processing", "succeeded", "reconciliation_required"]),
    ))
    .limit(1);
  const [dispute] = await db
    .select({ id: marketplacePaymentDisputes.id })
    .from(marketplacePaymentDisputes)
    .where(eq(marketplacePaymentDisputes.paymentId, paymentId))
    .limit(1);
  if (refund || dispute) {
    throw new StripeConnectError(
      "Courier settlement is held while a payment refund or dispute is recorded",
      409,
      "order_courier_refund_or_dispute",
    );
  }
}

async function loadEligibleCourier(driverId: string, mode: "test" | "live" = "test") {
  if (isHistoricalDriverProfileId(driverId)) {
    throw new StripeConnectError(
      "Historical courier profiles cannot receive new order settlements",
      409,
      "historical_courier_not_eligible",
    );
  }
  const [profile] = await db
    .select()
    .from(marketplaceDriverProfiles)
    .where(eq(marketplaceDriverProfiles.driverId, driverId))
    .limit(1);
  const [account] = await db
    .select()
    .from(marketplaceDriverAccounts)
    .where(eq(marketplaceDriverAccounts.driverId, driverId))
    .limit(1);
  if (
    !profile ||
    profile.status !== "active" ||
    !account ||
    account.driverId !== driverId ||
    (mode === "test" ? !isMarketplacePayoutReady(account) :
      account.status !== "active" || !account.stripeLiveAccountId)
  ) {
    throw new StripeConnectError(
      "The assigned courier does not have an active, Stripe-ready owned account",
      409,
      "courier_account_not_ready",
    );
  }
  const [providerConflict] = await db
    .select({ providerId: marketplaceProviderAccounts.providerId })
    .from(marketplaceProviderAccounts)
    .where(eq(marketplaceProviderAccounts.clerkUserId, account.clerkUserId))
    .limit(1);
  if (providerConflict) {
    throw new StripeConnectError(
      "The assigned courier ownership is shared with a provider account",
      409,
      "courier_ownership_conflict",
    );
  }
  return account;
}

async function verifyChargeAndFee(order: OrderRow, attempt: typeof marketplacePaymentAttempts.$inferSelect) {
  if (
    attempt.status !== "paid" ||
    attempt.captureStatus !== "succeeded" ||
    attempt.resourceType !== "order" ||
    attempt.resourceId !== order.id ||
    attempt.amountCents <= 0 ||
    attempt.currency.trim().toLowerCase() !== "aud" ||
    !attempt.stripeTransferGroup
  ) {
    throw new StripeConnectError(
      "Order payment is not a captured, matching Stripe AUD payment",
      409,
      "order_courier_payment_not_ready",
    );
  }
  await verifyNoRefundOrDispute(attempt.id);

  // This GET-only helper verifies the PaymentIntent metadata/ownership, the
  // charge and its balance transaction. Unknown processing fees never fund a
  // courier transfer.
  const fee = await reconcileStripeProcessingFee(attempt.id);
  if (!fee.stripeChargeId || !fee.stripeBalanceTransactionId) {
    throw new StripeConnectError(
      "The verified Stripe charge and balance transaction are required",
      409,
      "order_courier_charge_not_reconciled",
    );
  }

  const subtotalCents = cents(order.subtotal);
  const deliveryFeeCents = cents(order.deliveryFee);
  const commissionCents = cents(order.commission);
  const providerEarningsCents = cents(order.providerEarnings);
  const serviceTotalCents = cents(order.total);
  const earningsCents = cents(order.driverEarnings);
  // NABYA courier commission is the immutable retained delivery allocation.
  const quotedCourierCommission = (order.items as {
    metadata?: { courierCommissionCents?: number };
  })?.metadata?.courierCommissionCents;
  if (completionHeldParcel(order)) {
    if (subtotalCents === null || deliveryFeeCents === null || serviceTotalCents === null || earningsCents === null ||
        subtotalCents < 0 || deliveryFeeCents < 0 || serviceTotalCents <= 0 ||
        subtotalCents + deliveryFeeCents !== serviceTotalCents || commissionCents !== 0 || providerEarningsCents !== 0 ||
        quotedCourierCommission !== commissionInCents(serviceTotalCents, 20) ||
        earningsCents + quotedCourierCommission !== serviceTotalCents ||
        attempt.amountCents !== serviceTotalCents + quotedCustomerFee(order.pricingSnapshot) ||
        attempt.stripeDestinationAccountId !== null) {
      throw new StripeConnectError("Parcel transport amounts do not match the frozen held entitlement", 409, "parcel_accounting_mismatch");
    }
    const mode = paymentStripeMode(attempt);
    const charge = await stripeRequest(`/v1/charges/${encodeURIComponent(fee.stripeChargeId)}`, { mode });
    const metadata = (charge.metadata as StripeObject | undefined) ?? {};
    if (!stripeModeMarkerMatches(charge.livemode, mode) || charge.id !== fee.stripeChargeId ||
        charge.status !== "succeeded" || charge.paid !== true || charge.refunded === true || charge.disputed === true ||
        (typeof charge.amount_refunded === "number" && charge.amount_refunded !== 0) ||
        charge.amount !== attempt.amountCents || charge.currency !== "aud" ||
        stripeId(charge.payment_intent) !== attempt.stripePaymentIntentId ||
        stripeId(charge.transfer) || stripeId((charge.transfer_data as StripeObject | undefined)?.destination) ||
        (charge.application_fee_amount != null && charge.application_fee_amount !== 0) ||
        charge.transfer_group !== attempt.stripeTransferGroup || metadata.payment_id !== attempt.id ||
        metadata.resource_type !== "order" || metadata.resource_id !== order.id ||
        metadata.settlement_policy !== PARCEL_COMPLETION_SETTLEMENT_POLICY) {
      throw new StripeConnectError("Parcel capture is not the verified platform-held charge", 409, "parcel_platform_charge_mismatch");
    }
    return { paymentId: attempt.id, chargeId: fee.stripeChargeId, transferGroup: attempt.stripeTransferGroup,
      providerAccountId: null, courierEarningsCents: earningsCents, courierCommissionCents: quotedCourierCommission };
  }
  if (
    subtotalCents === null ||
    deliveryFeeCents === null ||
    commissionCents === null ||
    providerEarningsCents === null ||
    serviceTotalCents === null ||
    earningsCents === null ||
    subtotalCents < 0 ||
    deliveryFeeCents < 0 ||
    commissionCents < 0 ||
    serviceTotalCents !== subtotalCents + deliveryFeeCents ||
    providerEarningsCents !== subtotalCents - commissionCents ||
    // Historical snapshots keep their stored split; older rows without one used 80/20.
    (quotedCourierCommission === undefined
      ? earningsCents !== Math.round(deliveryFeeCents * 0.8)
      : !Number.isSafeInteger(quotedCourierCommission) ||
        quotedCourierCommission + earningsCents !== deliveryFeeCents) ||
    commissionCents > subtotalCents
  ) {
    throw new StripeConnectError(
      "Stored order amounts do not match the versioned courier settlement policy",
      409,
      "order_courier_accounting_mismatch",
    );
  }
  // Use the captured fee snapshot so historical payments are not repriced.
  const customerPaymentFeeCents = attempt.amountCents - serviceTotalCents;
  const expectedApplicationFeeCents =
    commissionCents + deliveryFeeCents + customerPaymentFeeCents;
  if (!Number.isSafeInteger(customerPaymentFeeCents) || customerPaymentFeeCents <= 0) {
    throw new StripeConnectError(
      "The stored Stripe charge amount does not match the settlement quote",
      409,
      "order_courier_charge_amount_mismatch",
    );
  }

  const mode = paymentStripeMode(attempt);
  assertStripeFinancialMode(mode);
  const [provider] = await db
    .select()
    .from(marketplaceProviderAccounts)
    .where(eq(marketplaceProviderAccounts.providerId, order.providerId))
    .limit(1);
  if (!provider || (mode === "test" ? !isMarketplacePayoutReady(provider) :
      provider.status !== "active" || !provider.stripeLiveAccountId)) {
    throw new StripeConnectError(
      "The provider destination for the original order charge is unavailable",
      409,
      "order_provider_destination_not_ready",
    );
  }
  const providerAccountId = mode === "live"
    ? await liveDestinationAccountFor((await findPaymentResource("order", order.id))!, undefined, "settlement")
    : provider.stripeAccountId;
  if (mode === "live" && providerAccountId !== attempt.stripeDestinationAccountId) {
    throw new StripeConnectError("Original LIVE destination changed", 409, "stripe_destination_mismatch");
  }

  const charge = await stripeRequest(
    `/v1/charges/${encodeURIComponent(fee.stripeChargeId)}`,
    { mode },
  );
  const transferId = stripeId(charge.transfer);
  const transferData = charge.transfer_data as StripeObject | undefined;
  const destination = stripeId(transferData?.destination);
  const metadata = (charge.metadata as StripeObject | undefined) ?? {};
  if (
    !stripeModeMarkerMatches(charge.livemode, mode) ||
    charge.id !== fee.stripeChargeId ||
    charge.status !== "succeeded" ||
    charge.paid !== true ||
    charge.refunded === true ||
    charge.disputed === true ||
    (typeof charge.amount_refunded === "number" && charge.amount_refunded > 0) ||
    charge.amount !== attempt.amountCents ||
    typeof charge.currency !== "string" ||
    charge.currency.trim().toLowerCase() !== "aud" ||
    charge.application_fee_amount !== expectedApplicationFeeCents ||
    destination !== providerAccountId ||
    charge.transfer_group !== attempt.stripeTransferGroup ||
    !transferId ||
    metadata.payment_id !== attempt.id ||
    metadata.resource_type !== "order" ||
    metadata.resource_id !== order.id
  ) {
    throw new StripeConnectError(
      "Stripe charge does not match the verified provider destination and courier split",
      409,
      "order_courier_charge_split_mismatch",
    );
  }

  const providerTransfer = await stripeRequest(
    `/v1/transfers/${encodeURIComponent(transferId)}`,
    { mode },
  );
  if (
    !stripeModeMarkerMatches(providerTransfer.livemode, mode) ||
    providerTransfer.id !== transferId ||
    providerTransfer.amount !== attempt.amountCents ||
    typeof providerTransfer.currency !== "string" ||
    providerTransfer.currency.trim().toLowerCase() !== "aud" ||
    stripeId(providerTransfer.destination) !== providerAccountId ||
    providerTransfer.transfer_group !== attempt.stripeTransferGroup ||
    providerTransfer.reversed === true ||
    providerTransfer.amount_reversed !== 0 ||
    typeof charge.application_fee_amount !== "number" ||
    attempt.amountCents - charge.application_fee_amount !== providerEarningsCents
  ) {
    throw new StripeConnectError(
      "Stripe provider transfer does not match the captured order gross and provider net",
      409,
      "order_courier_provider_transfer_mismatch",
    );
  }

  return {
    paymentId: attempt.id,
    chargeId: fee.stripeChargeId,
    transferGroup: attempt.stripeTransferGroup,
    providerAccountId: providerAccountId!,
    courierEarningsCents: earningsCents,
    courierCommissionCents: quotedCourierCommission ?? deliveryFeeCents - earningsCents,
  };
}

function assertSameObligation(
  payout: PayoutRow,
  context: {
    paymentId: string;
    orderId: string;
    driverId: string;
    courierOwnerId: string;
    amountCents: number;
    destinationAccountId: string;
    chargeId: string;
    transferGroup: string;
    policyVersion: string;
  },
) {
  if (
    payout.resourceType !== "order" ||
    payout.resourceId !== context.orderId ||
    payout.paymentId !== context.paymentId ||
    payout.recipientType !== "courier" ||
    payout.recipientId !== context.driverId ||
    payout.recipientOwnerId !== context.courierOwnerId ||
    payout.policyVersion !== context.policyVersion ||
    payout.amountCents !== context.amountCents ||
    payout.stripeDestinationAccountId !== context.destinationAccountId ||
    payout.stripeChargeId !== context.chargeId ||
    payout.stripeTransferGroup !== context.transferGroup ||
    typeof payout.stripeTransferAttemptKey !== "string" ||
    payout.stripeTransferAttemptKey.trim().length === 0 ||
    payout.stripeTransferAttemptKey.length > 255 ||
    payout.idempotencyKey !== payoutKey(context.orderId, context.policyVersion)
  ) {
    throw new StripeConnectError(
      "A conflicting courier settlement obligation already exists",
      409,
      "order_courier_obligation_conflict",
    );
  }
}

async function claimObligation(
  order: OrderRow,
  context: Awaited<ReturnType<typeof verifyChargeAndFee>> & {
    courierDestinationAccountId: string;
    courierOwnerId: string;
  },
) {
  const driverId = order.driverId!;
  const key = payoutKey(order.id, order.deliverySettlementPolicy!);
  if (key.length > 255) {
    return {
      kind: "held" as const,
      reason: "order id is too long for a bounded transfer idempotency key",
    };
  }
  const now = new Date();
  return withFinancialOrderLock(order.id, () => db.transaction(async (tx) => {
    const [currentOrder] = await tx
      .select()
      .from(marketplaceOrders)
      .where(eq(marketplaceOrders.id, order.id))
      .limit(1);
    if (!currentOrder || !validSettlementOrder(currentOrder)) {
      return { kind: "held" as const, reason: "order no longer qualifies" };
    }
    if (
      currentOrder.paymentId !== context.paymentId ||
      currentOrder.driverId !== driverId ||
      cents(currentOrder.driverEarnings) !== context.courierEarningsCents
    ) {
      return { kind: "held" as const, reason: "order payment or courier assignment changed" };
    }

    const [existing] = await tx
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.idempotencyKey, key))
      .limit(1);
    if (existing) {
      if (!existing.stripeTransferAttemptKey) {
        await tx
          .update(marketplacePayouts)
          .set({
            status: "reconciliation_required",
            failureCode: "stripe_transfer_attempt_key_missing_manual_reconciliation",
            nextRetryAt: null,
            settlementStatus: "pending",
          })
          .where(eq(marketplacePayouts.id, existing.id));
        return {
          kind: "held" as const,
          reason: "transfer attempt key is missing; manual reconciliation required",
        };
      }
      if (existing.recipientOwnerId !== context.courierOwnerId) {
        await tx
          .update(marketplacePayouts)
          .set({
            status: "reconciliation_required",
            failureCode: existing.recipientOwnerId
              ? "courier_owner_changed_manual_reconciliation"
              : "courier_owner_missing_manual_reconciliation",
            nextRetryAt: null,
            settlementStatus: "pending",
          })
          .where(eq(marketplacePayouts.id, existing.id));
        return {
          kind: "held" as const,
          reason: "courier owner is missing; manual reconciliation required",
        };
      }
      try {
        assertSameObligation(existing, {
          paymentId: context.paymentId,
          orderId: order.id,
          policyVersion: order.deliverySettlementPolicy!,
          driverId,
          courierOwnerId: context.courierOwnerId,
          amountCents: context.courierEarningsCents,
          destinationAccountId: context.courierDestinationAccountId,
          chargeId: context.chargeId,
          transferGroup: context.transferGroup,
        });
      } catch (error) {
        await tx
          .update(marketplacePayouts)
          .set({
            status: "reconciliation_required",
            failureCode:
              error instanceof StripeConnectError
                ? error.code
                : "order_courier_obligation_conflict",
            nextRetryAt: null,
            settlementStatus: "pending",
          })
          .where(eq(marketplacePayouts.id, existing.id));
        return {
          kind: "held" as const,
          reason: "conflicting courier obligation; manual reconciliation required",
        };
      }
      if (
        ["succeeded", "failed", "reversed", "partially_reversed", "reconciliation_required"].includes(
          existing.status,
        )
      ) {
        return { kind: "existing" as const, payout: existing };
      }
      if (
        existing.nextRetryAt &&
        existing.nextRetryAt.getTime() > now.getTime()
      ) {
        return { kind: "deferred" as const, payout: existing };
      }
      if (
        existing.lastAttemptAt &&
        now.getTime() - existing.lastAttemptAt.getTime() < ACTIVE_CLAIM_MS
      ) {
        return { kind: "busy" as const, payout: existing };
      }
      const [claimed] = await tx
        .update(marketplacePayouts)
        .set({
          status: "pending",
          attemptNumber: existing.attemptNumber + 1,
          lastAttemptAt: now,
          nextRetryAt: null,
        })
        .where(eq(marketplacePayouts.id, existing.id))
        .returning();
      return {
        kind: "claimed" as const,
        payout: requirePayout(claimed, "claim"),
      };
    }

    const [created] = await tx
      .insert(marketplacePayouts)
      .values({
        id: `order-courier-${randomUUID()}`,
        paymentId: context.paymentId,
        resourceType: "order",
        resourceId: order.id,
        recipientType: "courier",
        recipientId: driverId,
        recipientOwnerId: context.courierOwnerId,
        policyVersion: order.deliverySettlementPolicy!,
        amountCents: context.courierEarningsCents,
        idempotencyKey: key,
        status: "pending",
        providerReference: null,
        stripeDestinationAccountId: context.courierDestinationAccountId,
        stripeChargeId: context.chargeId,
        stripeTransferGroup: context.transferGroup,
        stripeTransferAttemptKey: key,
        firstAttemptAt: null,
        lastAttemptAt: now,
        attemptNumber: 1,
        settlementStatus: "pending",
      })
      .onConflictDoNothing({ target: marketplacePayouts.idempotencyKey })
      .returning();
    if (created) return { kind: "claimed" as const, payout: created };
    const [winner] = await tx
      .select()
      .from(marketplacePayouts)
      .where(eq(marketplacePayouts.idempotencyKey, key))
      .limit(1);
    if (!winner) {
      return { kind: "held" as const, reason: "courier obligation could not be reserved" };
    }
    if (!winner.stripeTransferAttemptKey) {
      await tx
        .update(marketplacePayouts)
        .set({
          status: "reconciliation_required",
          failureCode: "stripe_transfer_attempt_key_missing_manual_reconciliation",
          nextRetryAt: null,
          settlementStatus: "pending",
        })
        .where(eq(marketplacePayouts.id, winner.id));
      return {
        kind: "held" as const,
        reason: "transfer attempt key is missing; manual reconciliation required",
      };
    }
    if (winner.recipientOwnerId !== context.courierOwnerId) {
      await tx
        .update(marketplacePayouts)
        .set({
          status: "reconciliation_required",
          failureCode: winner.recipientOwnerId
            ? "courier_owner_changed_manual_reconciliation"
            : "courier_owner_missing_manual_reconciliation",
          nextRetryAt: null,
          settlementStatus: "pending",
        })
        .where(eq(marketplacePayouts.id, winner.id));
      return {
        kind: "held" as const,
        reason: "courier owner mismatch; manual reconciliation required",
      };
    }
    try {
      assertSameObligation(winner, {
        paymentId: context.paymentId,
        orderId: order.id,
        policyVersion: order.deliverySettlementPolicy!,
        driverId,
        courierOwnerId: context.courierOwnerId,
        amountCents: context.courierEarningsCents,
        destinationAccountId: context.courierDestinationAccountId,
        chargeId: context.chargeId,
        transferGroup: context.transferGroup,
      });
    } catch (error) {
      await tx
        .update(marketplacePayouts)
        .set({
          status: "reconciliation_required",
          failureCode:
            error instanceof StripeConnectError
              ? error.code
              : "order_courier_obligation_conflict",
          nextRetryAt: null,
          settlementStatus: "pending",
        })
        .where(eq(marketplacePayouts.id, winner.id));
      return {
        kind: "held" as const,
        reason: "conflicting courier obligation; manual reconciliation required",
      };
    }
    return { kind: "busy" as const, payout: winner };
  }));
}

function transferMatches(
  transfer: StripeObject,
  payout: PayoutRow,
  mode: "test" | "live" = "test",
) {
  const metadata = (transfer.metadata as StripeObject | undefined) ?? {};
  const destination = stripeId(transfer.destination);
  return (
    stripeModeMarkerMatches(transfer.livemode, mode) &&
    transfer.reversed !== true &&
    transfer.amount_reversed === 0 &&
    typeof transfer.id === "string" &&
    Number.isSafeInteger(transfer.amount) &&
    transfer.amount === payout.amountCents &&
    typeof transfer.currency === "string" &&
    transfer.currency.toLowerCase() === "aud" &&
    destination === payout.stripeDestinationAccountId &&
    transfer.transfer_group === payout.stripeTransferGroup &&
    (payout.policyVersion !== PARCEL_COMPLETION_SETTLEMENT_POLICY || stripeId(transfer.source_transaction) === payout.stripeChargeId) &&
    metadata.payout_id === payout.id &&
    metadata.order_id === payout.resourceId &&
    metadata.payment_id === payout.paymentId &&
    metadata.settlement_policy === payout.policyVersion
  );
}

async function findExistingTransfer(payout: PayoutRow) {
  const mode = await payoutStripeMode(payout);
  const query = new URLSearchParams({
    transfer_group: payout.stripeTransferGroup!,
    limit: "100",
  });
  const list = await stripeRequest(`/v1/transfers?${query.toString()}`, { mode });
  if (!Array.isArray(list.data) || list.has_more !== false) {
    throw new StripeConnectError(
      "Stripe transfer history is incomplete; courier settlement is held for reconciliation",
      503,
      "order_courier_transfer_list_incomplete",
    );
  }
  const transfers = list.data.filter((value): value is StripeObject => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const metadata = (value as StripeObject).metadata as StripeObject | undefined;
    return metadata?.payout_id === payout.id;
  });
  if (transfers.length > 1) {
    throw new StripeConnectError(
      "Multiple Stripe transfers reference the same courier obligation",
      409,
      "order_courier_duplicate_transfer_evidence",
    );
  }
  if (!transfers.length) return null;
  const [transfer] = transfers;
  if (!transferMatches(transfer, payout, mode)) {
    throw new StripeConnectError(
      "Existing Stripe transfer does not match the frozen courier obligation",
      409,
      "order_courier_transfer_mismatch",
    );
  }
  return transfer;
}

async function payoutStripeMode(payout: PayoutRow) {
  const [attempt] = await db.select().from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, payout.paymentId));
  if (!attempt || attempt.resourceId !== payout.resourceId ||
      attempt.resourceType !== payout.resourceType) {
    throw new StripeConnectError("Courier obligation has no matching payment", 409, "courier_payment_mismatch");
  }
  const mode = paymentStripeMode(attempt);
  assertStripeFinancialMode(mode);
  return mode;
}

async function courierDestination(
  account: typeof marketplaceDriverAccounts.$inferSelect, orderId: string, mode: "test" | "live",
) {
  if (mode === "test") return account.stripeAccountId!;
  const resource = await findPaymentResource("order", orderId);
  if (!resource) throw new StripeConnectError("Order not found", 404, "resource_not_found");
  const destination = await liveDestinationAccountFor(resource, account.driverId, "settlement");
  if (!resource.paymentId) throw new StripeConnectError("Payment not found", 409, "payment_not_ready");
  await assertFrozenCheckoutRecipient(resource.paymentId, "courier", account.driverId, destination, resource.driverEarningsCents);
  return destination;
}

async function assertStillPayable(payout: PayoutRow) {
  const [order] = await db
    .select()
    .from(marketplaceOrders)
    .where(eq(marketplaceOrders.id, payout.resourceId))
    .limit(1);
  if (
    !order ||
    !validSettlementOrder(order) ||
    order.deliverySettlementPolicy !== payout.policyVersion ||
    order.paymentId !== payout.paymentId ||
    order.driverId !== payout.recipientId
  ) {
    throw new StripeConnectError(
      "Order eligibility changed before the courier transfer",
      409,
      "order_courier_eligibility_changed",
    );
  }
  const [attempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, payout.paymentId))
    .limit(1);
  if (
    !attempt ||
    attempt.status !== "paid" ||
    attempt.captureStatus !== "succeeded" ||
    attempt.resourceType !== "order" ||
    attempt.resourceId !== order.id
  ) {
    throw new StripeConnectError(
      "Captured order payment is no longer eligible for courier settlement",
      409,
      "order_courier_payment_not_ready",
    );
  }
  await verifyNoRefundOrDispute(attempt.id);
  if (await completionHoldsPayout("order", order.id, completionHeldParcel(order))) {
    throw new StripeConnectError("Completion review changed before courier settlement", 409, "completion_review_required");
  }
  const mode = await payoutStripeMode(payout);
  const courier = await loadEligibleCourier(payout.recipientId, mode);
  if (
    courier.clerkUserId !== payout.recipientOwnerId ||
    await courierDestination(courier, order.id, mode) !== payout.stripeDestinationAccountId
  ) {
    throw new StripeConnectError(
      "Courier owner or payout account changed after the obligation was frozen",
      409,
      "courier_owner_or_destination_changed",
    );
  }

  const chargeContext = await verifyChargeAndFee(order, attempt);
  if (
    chargeContext.paymentId !== payout.paymentId ||
    chargeContext.chargeId !== payout.stripeChargeId ||
    chargeContext.transferGroup !== payout.stripeTransferGroup ||
    chargeContext.courierEarningsCents !== payout.amountCents
  ) {
    throw new StripeConnectError(
      "Order accounting or charge changed after the courier obligation was frozen",
      409,
      "order_courier_accounting_mismatch",
    );
  }
  return chargeContext;
}

async function markPending(
  payout: PayoutRow,
  reason: string,
  delayMs = RETRY_DELAY_MS,
) {
  const [updated] = await db
    .update(marketplacePayouts)
    .set({
      status: "pending",
      failureCode: reason,
      nextRetryAt: new Date(Date.now() + delayMs),
      lastAttemptAt: new Date(),
      settlementStatus: "pending",
    })
    .where(eq(marketplacePayouts.id, payout.id))
    .returning();
  return requirePayout(updated, "retry scheduling");
}

async function markReconciliationRequired(
  payout: PayoutRow,
  reason: string,
) {
  const [updated] = await db
    .update(marketplacePayouts)
    .set({
      status: "reconciliation_required",
      failureCode: reason,
      nextRetryAt: null,
      lastAttemptAt: new Date(),
      settlementStatus: "pending",
    })
    .where(eq(marketplacePayouts.id, payout.id))
    .returning();
  return requirePayout(updated, "reconciliation hold");
}

async function holdPendingObligation(orderId: string, reason: string) {
  const [payout] = await db
    .select()
    .from(marketplacePayouts)
    .where(and(eq(marketplacePayouts.resourceId, orderId), eq(marketplacePayouts.resourceType, "order"),
      inArray(marketplacePayouts.policyVersion, [PLATFORM_COURIER_SETTLEMENT_POLICY, PARCEL_COMPLETION_SETTLEMENT_POLICY])))
    .limit(1);
  if (payout?.status === "pending") {
    const heldPayout = await markReconciliationRequired(payout, reason);
    return held(orderId, heldPayout.failureCode ?? reason);
  }
  return held(orderId, reason);
}

async function persistTransfer(
  payout: PayoutRow,
  transfer: StripeObject,
) {
  if (!transferMatches(transfer, payout, await payoutStripeMode(payout)) || typeof transfer.id !== "string") {
    throw new StripeConnectError(
      "Stripe did not return a transfer matching the frozen courier obligation",
      502,
      "order_courier_transfer_response_mismatch",
    );
  }
  const [updated] = await db
    .update(marketplacePayouts)
    .set({
      status: "succeeded",
      failureCode: null,
      providerReference: transfer.id,
      stripeTransferId: transfer.id,
      nextRetryAt: null,
      lastAttemptAt: new Date(),
      settlementStatus: "pending",
      reconciledAt: new Date(),
    })
    .where(eq(marketplacePayouts.id, payout.id))
    .returning();
  return requirePayout(updated, "transfer recording");
}

async function submitOrRecoverTransfer(payout: PayoutRow) {
  const currentAttemptKey = payout.stripeTransferAttemptKey;
  if (!currentAttemptKey) {
    return markReconciliationRequired(
      payout,
      "stripe_transfer_attempt_key_missing_manual_reconciliation",
    );
  }
  const existingTransfer = await findExistingTransfer(payout);
  if (existingTransfer) return persistTransfer(payout, existingTransfer);

  if (payout.failureCode === "insufficient_platform_balance") {
    // A complete GET listing found no transfer after Stripe definitively
    // rejected the preceding attempt for balance. Rotate the persisted key and
    // reset the ambiguity window atomically so concurrent replayers cannot
    // rotate the same attempt twice.
    const nextAttemptKey = `nabya-courier-transfer-${randomUUID()}`;
    const [rotated] = await db
      .update(marketplacePayouts)
      .set({
        stripeTransferAttemptKey: nextAttemptKey,
        firstAttemptAt: null,
        failureCode: null,
        lastAttemptAt: new Date(),
      })
      .where(
        and(
          eq(marketplacePayouts.id, payout.id),
          eq(marketplacePayouts.status, "pending"),
          eq(
            marketplacePayouts.stripeTransferAttemptKey,
            currentAttemptKey,
          ),
          eq(marketplacePayouts.failureCode, "insufficient_platform_balance"),
        ),
      )
      .returning();
    if (rotated) {
      payout = rotated;
    } else {
      const [current] = await db
        .select()
        .from(marketplacePayouts)
        .where(eq(marketplacePayouts.id, payout.id))
        .limit(1);
      // A concurrent worker already rotated the attempt key and is responsible
      // for the ensuing POST; this invocation only reports the current state.
      return requirePayout(current, "balance retry reconciliation");
    }
  }

  if (
    payout.firstAttemptAt &&
    Date.now() - payout.firstAttemptAt.getTime() >= STRIPE_IDEMPOTENCY_WINDOW_MS
  ) {
    return markReconciliationRequired(
      payout,
      "transfer_outcome_unknown_after_idempotency_window",
    );
  }

  // Validate the frozen order, payment, courier owner and charge before
  // recording the first possible Stripe attempt.
  const chargeContext = await assertStillPayable(payout);
  if (!payout.stripeTransferAttemptKey) {
    return markReconciliationRequired(
      payout,
      "stripe_transfer_attempt_key_missing_manual_reconciliation",
    );
  }
  const now = new Date();
  const [stamped] = await db
    .update(marketplacePayouts)
    .set({
      firstAttemptAt: sql`coalesce(${marketplacePayouts.firstAttemptAt}, ${now})`,
      lastAttemptAt: now,
    })
    .where(eq(marketplacePayouts.id, payout.id))
    .returning();
  payout = requirePayout(stamped, "attempt timestamp recording");

  try {
    const transfer = await stripeRequest("/v1/transfers", {
      mode: await payoutStripeMode(payout),
      method: "POST",
      idempotencyKey: payout.stripeTransferAttemptKey!,
      body: {
        amount: payout.amountCents,
        currency: "aud",
        destination: payout.stripeDestinationAccountId!,
        transfer_group: payout.stripeTransferGroup!,
        ...(payout.policyVersion === PARCEL_COMPLETION_SETTLEMENT_POLICY
          ? { source_transaction: payout.stripeChargeId! } : {}),
        "metadata[payout_id]": payout.id,
        "metadata[order_id]": payout.resourceId,
        "metadata[payment_id]": payout.paymentId,
        "metadata[settlement_policy]": payout.policyVersion!,
        "metadata[courier_commission_cents]": chargeContext.courierCommissionCents,
        "metadata[courier_commission_label]": NABYA_COURIER_COMMISSION_LABEL,
      },
    });
    if (!transferMatches(transfer, payout, await payoutStripeMode(payout))) {
      throw new StripeConnectError(
        "Stripe transfer response does not match the frozen courier obligation",
        502,
        "order_courier_transfer_response_mismatch",
      );
    }
    return persistTransfer(payout, transfer);
  } catch (error) {
    if (
      error instanceof StripeConnectError &&
      error.code === "balance_insufficient"
    ) {
      // Stripe confirms this attempt created no transfer. Keep the attempt
      // time until the next complete GET listing confirms no transfer.
      return markPending(payout, "insufficient_platform_balance");
    }
    // All other POST errors, including 409 idempotency_key_in_use and network
    // failures, are treated as ambiguous. Reconcile by GET before any retry.
    return markPending(
      payout,
      error instanceof StripeConnectError
        ? `transfer_outcome_unknown:${error.code}`
        : "transfer_outcome_unknown",
      RETRY_DELAY_MS,
    );
  }
}

export async function processOrderCourierSettlement(
  orderId: string,
): Promise<SettlementResult> {
  if (process.env.NODE_ENV === "production") {
    const [payment] = await db.select({ mode: marketplacePaymentAttempts.stripeMode }).from(marketplaceOrders)
      .innerJoin(marketplacePaymentAttempts, eq(marketplaceOrders.paymentId, marketplacePaymentAttempts.id))
      .where(eq(marketplaceOrders.id, orderId));
    if (payment?.mode !== "live") return held(orderId, "Production settlement requires an explicit LIVE payment");
    assertStripeFinancialMode("live");
  }
  const [order] = await db
    .select()
    .from(marketplaceOrders)
    .where(eq(marketplaceOrders.id, orderId))
    .limit(1);
  if (!order) return holdPendingObligation(orderId, "order not found");
  if (order.deliverySettlementPolicy !== PLATFORM_COURIER_SETTLEMENT_POLICY && !completionHeldParcel(order)) {
    return holdPendingObligation(
      orderId,
      "order is not eligible for this settlement policy",
    );
  }
  if (order.kind === "parcel" && !completionHeldParcel(order)) {
    return holdPendingObligation(orderId, "parcel settlement policy is not enabled");
  }
  if (!validSettlementOrder(order)) {
    return holdPendingObligation(
      orderId,
      "order is not paid, completed, assigned, or payable",
    );
  }
  if (await completionHoldsPayout("order", orderId, completionHeldParcel(order))) {
    // No obligation is recorded: the order is picked up again once confirmed or released.
    return held(orderId, "completion not confirmed or released");
  }

  const paymentId = order.paymentId!;
  const driverId = order.driverId!;
  const [attempt] = await db
    .select()
    .from(marketplacePaymentAttempts)
    .where(eq(marketplacePaymentAttempts.id, paymentId))
    .limit(1);
  if (!attempt) return holdPendingObligation(orderId, "payment attempt not found");
  const [knownObligation] = await db
    .select()
    .from(marketplacePayouts)
    .where(eq(marketplacePayouts.idempotencyKey, payoutKey(orderId, order.deliverySettlementPolicy!)))
    .limit(1);
  if (knownObligation && !knownObligation.stripeTransferAttemptKey) {
    const heldPayout = await markReconciliationRequired(
      knownObligation,
      "stripe_transfer_attempt_key_missing_manual_reconciliation",
    );
    return {
      status: "held",
      orderId,
      reason: heldPayout.failureCode ?? "transfer attempt key is missing",
    };
  }
  if (knownObligation && !knownObligation.recipientOwnerId) {
    const heldPayout = await markReconciliationRequired(
      knownObligation,
      "courier_owner_missing_manual_reconciliation",
    );
    return {
      status: "held",
      orderId,
      reason: heldPayout.failureCode ?? "courier owner is missing",
    };
  }
  if (knownObligation) {
    const [currentOwner] = await db
      .select({ clerkUserId: marketplaceDriverAccounts.clerkUserId })
      .from(marketplaceDriverAccounts)
      .where(eq(marketplaceDriverAccounts.driverId, knownObligation.recipientId))
      .limit(1);
    if (
      knownObligation.recipientId !== driverId ||
      !currentOwner ||
      currentOwner.clerkUserId !== knownObligation.recipientOwnerId
    ) {
      const heldPayout = await markReconciliationRequired(
        knownObligation,
        "courier_owner_changed_manual_reconciliation",
      );
      return {
        status: "held",
        orderId,
        reason: heldPayout.failureCode ?? "courier owner changed",
      };
    }
  }
  const nowMs = Date.now();
  if (
    knownObligation?.status === "pending" &&
    knownObligation.nextRetryAt &&
    knownObligation.nextRetryAt.getTime() > nowMs
  ) {
    return {
      status: "pending",
      payout: knownObligation,
      reason: knownObligation.failureCode ?? "retry scheduled",
    };
  }
  if (
    knownObligation?.status === "pending" &&
    knownObligation.lastAttemptAt &&
    nowMs - knownObligation.lastAttemptAt.getTime() < ACTIVE_CLAIM_MS
  ) {
    return { status: "in_progress", payout: knownObligation };
  }
  if (
    knownObligation &&
    ["failed", "reversed", "partially_reversed", "reconciliation_required"].includes(
      knownObligation.status,
    )
  ) {
    return {
      status: "held",
      orderId,
      reason: knownObligation.failureCode ?? "manual reconciliation required",
    };
  }
  const [refund] = await db
    .select({ id: marketplaceRefunds.id })
    .from(marketplaceRefunds)
    .where(and(
      eq(marketplaceRefunds.paymentId, paymentId),
      inArray(marketplaceRefunds.status, ["processing", "succeeded", "reconciliation_required"]),
    ))
    .limit(1);
  const [dispute] = await db
    .select({ id: marketplacePaymentDisputes.id })
    .from(marketplacePaymentDisputes)
    .where(eq(marketplacePaymentDisputes.paymentId, paymentId))
    .limit(1);
  if (refund || dispute) {
    return holdPendingObligation(
      orderId,
      "payment has a refund or dispute record",
    );
  }
  let courierAccount: typeof marketplaceDriverAccounts.$inferSelect;
  let chargeContext: Awaited<ReturnType<typeof verifyChargeAndFee>>;
  try {
    const mode = paymentStripeMode(attempt);
    assertStripeFinancialMode(mode);
    courierAccount = await loadEligibleCourier(driverId, mode);
    if (
      knownObligation &&
      knownObligation.recipientOwnerId !== courierAccount.clerkUserId
    ) {
      const heldPayout = await markReconciliationRequired(
        knownObligation,
        "courier_owner_changed_manual_reconciliation",
      );
      return {
        status: "held",
        orderId,
        reason: heldPayout.failureCode ?? "courier owner changed",
      };
    }
    chargeContext = await verifyChargeAndFee(order, attempt);
  } catch (error) {
    const reason =
      error instanceof Error
        ? error.message
        : "courier settlement validation failed";
    if (knownObligation?.status === "pending") {
      if (error instanceof StripeConnectError && error.statusCode >= 500) {
        await markPending(
          knownObligation,
          knownObligation.failureCode === "insufficient_platform_balance"
            ? "insufficient_platform_balance"
            : error.code,
        );
      } else {
        await markReconciliationRequired(
          knownObligation,
          "courier_settlement_validation_failed",
        );
      }
    }
    return held(
      orderId,
      reason,
    );
  }

  const claim = await claimObligation(order, {
    ...chargeContext,
    courierDestinationAccountId: await courierDestination(courierAccount, order.id, paymentStripeMode(attempt)),
    courierOwnerId: courierAccount.clerkUserId,
  });
  if (claim.kind === "held") return held(orderId, claim.reason);
  if (claim.kind === "busy") return { status: "in_progress", payout: claim.payout };
  if (claim.kind === "deferred") {
    return {
      status: "pending",
      payout: claim.payout,
      reason: claim.payout.failureCode ?? "retry scheduled",
    };
  }
  let payout: PayoutRow = claim.payout;

  try {
    if (payout.status === "succeeded" && payout.stripeTransferId) {
      const existing = await findExistingTransfer(payout);
      if (!existing) {
        payout = await markReconciliationRequired(
          payout,
          "recorded_transfer_missing_from_stripe",
        );
        return { status: "held", orderId, reason: payout.failureCode! };
      }
      payout = await persistTransfer(payout, existing);
      return { status: "transferred", payout };
    }
    if (payout.status === "succeeded") {
      payout = await markReconciliationRequired(
        payout,
        "succeeded_obligation_missing_transfer_id",
      );
      return { status: "held", orderId, reason: payout.failureCode! };
    }
    if (["failed", "reversed", "partially_reversed", "reconciliation_required"].includes(payout.status)) {
      return {
        status: "held",
        orderId,
        reason: payout.failureCode ?? "manual reconciliation required",
      };
    }
    if (
      payout.recipientOwnerId !== courierAccount.clerkUserId ||
      payout.stripeDestinationAccountId !== await courierDestination(courierAccount, order.id, paymentStripeMode(attempt))
    ) {
      payout = await markReconciliationRequired(
        payout,
        "courier_owner_or_destination_changed",
      );
      return { status: "held", orderId, reason: payout.failureCode! };
    }
    payout = await withFinancialOrderLock(orderId, async () => {
      await verifyNoRefundOrDispute(payout.paymentId);
      return submitOrRecoverTransfer(payout);
    });
    if (payout.status === "succeeded" && payout.stripeTransferId) {
      return { status: "transferred", payout };
    }
    if (
      ["failed", "reversed", "reconciliation_required"].includes(payout.status)
    ) {
      return {
        status: "held",
        orderId,
        reason: payout.failureCode ?? "manual reconciliation required",
      };
    }
    if (["failed", "reversed", "reconciliation_required"].includes(payout.status)) {
      return {
        status: "held",
        orderId,
        reason: payout.failureCode ?? "manual reconciliation required",
      };
    }
    return {
      status: "pending",
      payout,
      reason: payout.failureCode ?? "transfer pending reconciliation",
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Stripe transfer reconciliation failed";
    if (
      payout.status === "succeeded" ||
      (error instanceof StripeConnectError && error.statusCode < 500)
    ) {
      const heldPayout = await markReconciliationRequired(
        payout,
        error instanceof StripeConnectError
          ? error.code
          : "recorded_transfer_reconciliation_failed",
      );
      return { status: "held", orderId, reason: heldPayout.failureCode! };
    }
    const pending = await markPending(
      payout,
      payout.failureCode === "insufficient_platform_balance"
        ? "insufficient_platform_balance"
        : "transfer_reconciliation_failed",
    );
    return { status: "pending", payout: pending, reason: message };
  }
}

export async function runDueOrderCourierSettlements() {
  const now = new Date();
  const unclaimedEligibility = and(
    process.env.NODE_ENV === "production" ? sql`exists (select 1 from marketplace_payment_attempts payment
      where payment.id=${marketplaceOrders.paymentId} and payment.stripe_mode='live')` : undefined,
    or(
      and(eq(marketplaceOrders.deliverySettlementPolicy, PLATFORM_COURIER_SETTLEMENT_POLICY), ne(marketplaceOrders.kind, "parcel")),
      and(eq(marketplaceOrders.deliverySettlementPolicy, PARCEL_COMPLETION_SETTLEMENT_POLICY), eq(marketplaceOrders.kind, "parcel")),
    ),
    eq(marketplaceOrders.paymentStatus, "paid"),
    inArray(marketplaceOrders.status, ["delivered", "completed"]),
    sql`${marketplaceOrders.driverEarnings}::numeric > 0`,
    sql`${marketplaceOrders.driverId} is not null`,
    sql`not exists (
      select 1
      from marketplace_completion_confirmations c
      where c.resource_type = 'order'
        and c.resource_id = ${marketplaceOrders.id}
        and c.state not in ('confirmed', 'released')
    )`,
    sql`(${marketplaceOrders.deliverySettlementPolicy} <> ${PARCEL_COMPLETION_SETTLEMENT_POLICY} or exists (
      select 1 from marketplace_completion_confirmations c
      where c.resource_type = 'order' and c.resource_id = ${marketplaceOrders.id}
        and c.state in ('confirmed', 'released')
    ))`,
    sql`not exists (
      select 1
      from marketplace_payouts p
      where p.resource_type = 'order'
        and p.resource_id = ${marketplaceOrders.id}
        and p.policy_version = ${marketplaceOrders.deliverySettlementPolicy}
    )`,
  );
  const [eligibleCountRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(marketplaceOrders)
    .where(unclaimedEligibility);
  const eligibleCount = Number(eligibleCountRow?.count ?? 0);
  const batchCount = Math.ceil(eligibleCount / RUN_LIMIT);
  const minuteBucket = Math.floor(now.getTime() / 60_000);
  const eligibleOffset =
    batchCount > 0 ? (minuteBucket % batchCount) * RUN_LIMIT : 0;
  const unclaimedOrders =
    eligibleCount > 0
      ? await db
          .select({ id: marketplaceOrders.id })
          .from(marketplaceOrders)
          .where(unclaimedEligibility)
          .orderBy(asc(marketplaceOrders.createdAt), asc(marketplaceOrders.id))
          .limit(RUN_LIMIT)
          .offset(eligibleOffset)
      : [];
  const pending = await db
    .select({ id: marketplacePayouts.resourceId })
    .from(marketplacePayouts)
    .where(
      and(
        eq(marketplacePayouts.resourceType, "order"),
        process.env.NODE_ENV === "production" ? sql`exists (select 1 from marketplace_payment_attempts payment
          where payment.id=${marketplacePayouts.paymentId} and payment.stripe_mode='live')` : undefined,
        inArray(
          marketplacePayouts.policyVersion,
          [PLATFORM_COURIER_SETTLEMENT_POLICY, PARCEL_COMPLETION_SETTLEMENT_POLICY],
        ),
        eq(marketplacePayouts.status, "pending"),
        or(
          isNull(marketplacePayouts.nextRetryAt),
          lte(marketplacePayouts.nextRetryAt, now),
        ),
        or(
          isNull(marketplacePayouts.lastAttemptAt),
          lte(
            marketplacePayouts.lastAttemptAt,
            new Date(now.getTime() - ACTIVE_CLAIM_MS),
          ),
        ),
      ),
    )
    .orderBy(
      asc(marketplacePayouts.lastAttemptAt),
      asc(marketplacePayouts.createdAt),
      asc(marketplacePayouts.id),
    )
    .limit(RUN_LIMIT);
  const results: SettlementResult[] = [];
  for (const { id: orderId } of [...pending, ...unclaimedOrders]) {
    try {
      results.push(await processOrderCourierSettlement(orderId));
    } catch (error) {
      results.push(
        held(
          orderId,
          error instanceof Error ? error.message : "courier settlement failed",
        ),
      );
    }
  }
  return results;
}
